    const style = document.createElement('style')
    style.textContent = `
button:not(.kode-dir-row):is([data-kode-kind="directory"],[data-kode-kind="video"])>svg{display:none}
button:not(.kode-dir-row):is([data-kode-kind="directory"],[data-kode-kind="video"])::before{content:"";display:inline-block;width:1em;height:1em;flex:none;background:currentColor;mask-image:var(--kode-reference-icon);mask-position:center;mask-size:contain;mask-repeat:no-repeat}
button[data-kode-kind="directory"]{--kode-reference-icon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M1 4a2 2 0 0 1 2-2h3l2 2h5a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2z'/%3E%3C/svg%3E")}
button[data-kode-kind="video"]{--kode-reference-icon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath fill-rule='evenodd' d='M3 2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm3 3v6l5-3z'/%3E%3C/svg%3E")}

.kode-preview{box-sizing:border-box;height:100%;min-width:0;overflow:auto;padding:12px;color:var(--dsw-alias-label-primary)}
.kode-file-preview{display:flex;flex-direction:column}
.kode-file-preview>.kode-preview-header{flex:none}
.kode-file-preview iframe{display:block;flex:1 1 auto;min-height:0;width:100%;border:0}
.kode-preview-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px;margin-bottom:10px;border:1px solid var(--dsw-alias-border-l,var(--dsw-alias-border-l2));border-radius:8px;background:var(--dsw-alias-bg-module-platform)}
.kode-preview-tab{position:relative;padding:0}
.kode-preview-tab>iframe{display:block}
.kode-preview .kode-preview-glass{position:absolute;z-index:4;top:0;width:max-content;max-width:calc(100% - 16px);box-sizing:border-box;display:grid;gap:8px;margin:0;border-radius:var(--kode-float-radius-card,16px);border:1px solid var(--kode-float-border,var(--dsw-alias-border-l,var(--dsw-alias-border-l2)));background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 82%,transparent);backdrop-filter:blur(20px) saturate(160%);box-shadow:var(--kode-float-shadow,0 8px 24px #0003);opacity:1;transition:opacity 130ms ease}
.kode-preview-glass[inert]{opacity:0;visibility:hidden;pointer-events:none}
.kode-preview-glass .kode-file-path{font-family:monospace;white-space:normal;overflow-wrap:anywhere}
.kode-preview-glass .kode-preview-name small{margin-inline-start:8px;font-size:10px;color:var(--dsw-alias-label-secondary)}
.kode-preview-glass .kode-preview-actions{justify-content:flex-start;flex-wrap:nowrap;overflow-x:auto;padding:2px;margin:0}
.kode-preview .kode-preview-glass button[aria-pressed=true]{border-color:var(--dsw-alias-border-l,var(--dsw-alias-border-l2))}
.kode-preview-glass button[aria-pressed=true]::before{content:"";width:5px;height:5px;margin-inline-end:5px;border-radius:50%;background:#0a84ff}
@media(prefers-reduced-motion:reduce){.kode-preview .kode-preview-glass{transition:none}}
.kode-preview-trail,.kode-preview-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.kode-preview-trail{flex:1 1 160px}
.kode-preview-actions{margin-inline-start:auto;justify-content:flex-end}
.kode-preview button,.kode-preview-actions a{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:26px;margin:0;padding:2px 7px;border:1px solid transparent;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;text-decoration:none;cursor:pointer}
.kode-preview-actions :is(button,a){flex:none;height:26px;line-height:1;white-space:nowrap;border-color:var(--dsw-alias-border-l,var(--dsw-alias-border-l2))}
.kode-preview .kode-preview-actions button[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);border-color:currentColor}
.kode-preview :is(button,a):hover{background:var(--dsw-alias-interactive-bg-hover);color:inherit;text-decoration:none}
.kode-preview :is(button,a,input):focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-accent-primary,var(--dsw-alias-state-business-primary,#3d6ff5)));outline-offset:1px}
.kode-preview-trail button{max-width:100%;overflow-wrap:anywhere;text-align:start}
.kode-preview-trail svg,.kode-dir-row svg{width:16px;height:16px;flex:none}
.kode-preview-trail svg,.kode-dir-row .kode-dir-entry-icon{fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round;stroke-linejoin:round}
.kode-preview-name,.kode-file-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-preview-separator,.kode-dir-size,.kode-dir-filter,.kode-file-path{color:var(--dsw-alias-label-secondary)}
.kode-dir-filter{display:flex;align-items:center;gap:6px;width:fit-content;margin:0 0 6px 4px;font-size:12px;cursor:pointer}
.kode-dir-filter input{margin:0;accent-color:var(--dsw-alias-accent-primary,var(--dsw-alias-state-business-primary,#3d6ff5))}
.kode-dir-preview .kode-dir-list{list-style:none;margin:0;padding:0}
.kode-dir-preview button.kode-dir-row{width:100%;justify-content:flex-start;gap:8px;min-height:30px;padding:4px 8px;text-align:start}
.kode-dir-size{flex:none;margin-inline-start:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.kode-file-heading{min-width:0;flex:1 1 160px}
.kode-file-heading strong{display:block;font-size:14px}
.kode-file-path{margin-top:3px;font-size:12px}
.kode-file-code{margin:0;padding:12px;overflow:auto;border:1px solid var(--dsw-alias-border-l,var(--dsw-alias-border-l2));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}
.kode-file-media{display:block;max-width:100%;max-height:70vh;margin:0 auto;object-fit:contain;border-radius:8px}

.kode-conversation-navigation{display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);height:100%;min-height:0;min-width:0}
.kode-conversation-body,.kode-conversation-loading{grid-area:1/1;min-height:0;min-width:0}
.kode-conversation-body[aria-busy=true]{visibility:hidden}
.kode-conversation-loading{display:flex;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:13px}
.kode-conversation-loading>svg{animation:kode-loading-spin 850ms linear infinite}
@keyframes kode-loading-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.kode-conversation-loading>svg{animation:none}.kode-relay-chevron-btn>svg,.kode-panel-split-chevron>svg,.kode-tool-heading>svg{transition:none}}
.kode-review-symbol{position:relative;display:inline-flex}
/* Status corner: unified 8px dot cut out of the glyph by a 1.5px ring of panel background; the mark is badge artwork, independent of the host's panel SVG sizing. */
[data-review-status]{position:absolute;right:-2.5px;bottom:-2.5px;display:grid;place-items:center;width:8px;height:8px;box-sizing:border-box;padding:0;border-radius:50%;corner-shape:round;background:var(--kode-review-fill);box-shadow:0 0 0 1.5px var(--kode-badge-gap,var(--dsw-alias-bg-layer-1));font-size:0}
[data-review-status]::after{content:'';width:5px;height:5px;background:center / contain no-repeat var(--kode-review-glyph,none)}
[data-review-status=open]{--kode-review-fill:#1a7f37}
[data-review-status=draft]{--kode-review-fill:#6e7781;--kode-review-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='3' cy='3' r='1.6' stroke-width='1.2'/%3E%3C/svg%3E")}
[data-review-status=merged]{--kode-review-fill:#8250df;--kode-review-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M.9 3.2l1.4 1.4L5.1 1.5' stroke-width='1.3'/%3E%3C/svg%3E")}
[data-review-status=closed]{--kode-review-fill:#cf222e;--kode-review-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.2 1.2l3.6 3.6M4.8 1.2L1.2 4.8' stroke-width='1.3'/%3E%3C/svg%3E")}
body[data-ds-dark-theme] [data-review-status=open]{--kode-review-fill:#3fb950}body[data-ds-dark-theme] [data-review-status=draft]{--kode-review-fill:#7d8590}body[data-ds-dark-theme] [data-review-status=merged]{--kode-review-fill:#a371f7}body[data-ds-dark-theme] [data-review-status=closed]{--kode-review-fill:#f85149}
.kode-tapd-symbol{position:relative;display:inline-flex}
/* TAPD ticket status corner: 9px badge cut from the ticket glyph by a 1.5px ring of panel background. */
[data-ticket-tone]{position:absolute;right:-2.5px;bottom:-2.5px;display:grid;place-items:center;width:9px;height:9px;box-sizing:border-box;padding:0;border-radius:50%;corner-shape:round;background:var(--kode-ticket-badge);box-shadow:0 0 0 1.5px var(--kode-badge-gap,var(--dsw-alias-bg-layer-1));font-size:0}
[data-ticket-tone]::after{content:'';width:5.5px;height:5.5px;background:center / contain no-repeat var(--kode-ticket-glyph,none)}
[data-ticket-tone=pending]{--kode-ticket-badge:#bf8700}
[data-ticket-tone=verify]{--kode-ticket-badge:#0969da;--kode-ticket-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M.9 3.2l1.4 1.4L5.1 1.5' stroke-width='1.3'/%3E%3C/svg%3E")}
[data-ticket-tone=closed]{--kode-ticket-badge:#6e7781;--kode-ticket-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.2 3h3.6' stroke-width='1.4'/%3E%3C/svg%3E")}
[data-ticket-tone=custom]{--kode-ticket-badge:#6e7781;--kode-ticket-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='3' cy='3' r='1.6' stroke-width='1.2'/%3E%3C/svg%3E")}
body[data-ds-dark-theme] [data-ticket-tone=pending]{--kode-ticket-badge:#d29922}body[data-ds-dark-theme] [data-ticket-tone=verify]{--kode-ticket-badge:#4493f8}body[data-ds-dark-theme] :is([data-ticket-tone=closed],[data-ticket-tone=custom]){--kode-ticket-badge:#7d8590}
.kode-tapd-remove{z-index:2}
.kode-tapd-remove-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.kode-panel-link{color:inherit;text-decoration:none}
@media(hover:hover){[data-session-panel-row]:has(>:is(.kode-panel-link,.kode-panel-split-body)):hover{background:var(--dsw-alias-interactive-bg-hover)}}
.kode-panel-link:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:var(--dsw-radius-sm)}
.kode-panel-split-body{cursor:pointer}
.kode-panel-split-toggle{all:unset;box-sizing:border-box;display:flex;align-items:baseline;flex:1 1 auto;min-width:0;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer}
.kode-panel-split-toggle>[data-row-part=content]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-panel-split-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:var(--dsw-radius-sm)}
/* Compact metadata owns a right-aligned grid track; both title and detail can shrink without pushing the row wide. */
[data-kode-panel-row][data-kode-compact] [data-row-part=lines]{display:grid;grid-template-columns:minmax(0,1fr) fit-content(55%);align-items:baseline;gap:6px}
/* Fade cover, shared by every profile-card row with a right-edge action: the action takes no room in the row. It
   appears over the end of the text on hover or keyboard focus (a disclosure chevron also while its row is open), and
   the text beneath fades out instead of shifting. Touch has no hover: × stays in the row's flow, always reachable,
   and a chevron shows only on an open row. Mask widths: the action's overlap with the text plus a 12px fade. */
[data-kode-panel-row]>[data-row-part=trailing]{position:absolute;top:calc(50% - 7px);right:6px;opacity:0;pointer-events:none;transition:opacity 120ms ease,transform 160ms ease}
[data-kode-panel-row]>[data-row-part=trailing]:has(button){top:50%;transform:translateY(-50%);display:inline-flex;align-items:center}
[data-kode-panel-row]:has(:focus-visible)>[data-row-part=trailing]:has(button){opacity:1;pointer-events:auto}
[data-kode-panel-row]:has(>button[aria-expanded=true])>[data-row-part=trailing]{opacity:1;transform:rotate(180deg)}
[data-kode-panel-row]:has(>button[aria-expanded=true]) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 16px,#000 28px);mask-image:linear-gradient(to left,transparent 0 16px,#000 28px)}
[data-kode-panel-row]>[data-row-part=trailing][data-split-chevron]{position:absolute;top:50%;right:2px;transform:translateY(-50%);z-index:3;display:inline-flex;align-items:center;justify-content:center;opacity:0;pointer-events:none;transition:opacity 120ms ease}
[data-kode-panel-row]:is(:focus-within,:has(:focus-visible),:has(.kode-panel-split-toggle[aria-expanded=true]),:has(.kode-panel-split-chevron[aria-expanded=true]))>[data-row-part=trailing][data-split-chevron]{opacity:1;pointer-events:auto}
[data-kode-panel-row]:is(:focus-within,:has(:focus-visible),:has(.kode-panel-split-toggle[aria-expanded=true]),:has(.kode-panel-split-chevron[aria-expanded=true])):has(>[data-row-part=trailing][data-split-chevron]) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 20px,#000 32px);mask-image:linear-gradient(to left,transparent 0 20px,#000 32px)}
.kode-panel-split-chevron{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background 120ms ease,color 120ms ease}
@media(hover:hover){.kode-panel-split-chevron:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.kode-panel-split-chevron:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-panel-split-chevron>svg{transition:transform 160ms ease}
.kode-panel-split-chevron[aria-expanded=true]>svg{transform:rotate(180deg)}
[data-kode-panel-row]>.kode-panel-remove{display:none;position:absolute;top:calc(50% - 11px);right:3px;flex:none;place-items:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
[data-kode-panel-row]>.kode-panel-remove[aria-disabled=true]{cursor:default}
[data-kode-panel-row]>.kode-panel-remove:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
:is([data-kode-removing],[data-kode-remove-failed])>.kode-panel-remove{display:inline-grid}
@media(hover:hover){[data-kode-panel-row]:is(:hover,:has(:focus-visible))>[data-row-part=trailing]{opacity:1}
[data-kode-panel-row]:is(:hover,:has(:focus-visible))>[data-row-part=trailing]:has(button){opacity:1;pointer-events:auto}
[data-kode-panel-row]:hover>[data-row-part=trailing][data-split-chevron]{opacity:1;pointer-events:auto}
[data-kode-panel-row]:is(:hover,:has(:focus-visible)):has(>[data-row-part=trailing]) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 16px,#000 28px);mask-image:linear-gradient(to left,transparent 0 16px,#000 28px)}
[data-kode-panel-row]:is(:hover,:has(:focus-visible)):has(>[data-row-part=trailing] button) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 42px,#000 56px);mask-image:linear-gradient(to left,transparent 0 42px,#000 56px)}
[data-kode-panel-row]:is(:hover,:has(:focus-visible)):has(>[data-row-part=trailing][data-split-chevron] button) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 20px,#000 32px);mask-image:linear-gradient(to left,transparent 0 20px,#000 32px)}
[data-kode-panel-row]:is(:hover,:has(:focus-visible))>.kode-panel-remove{display:inline-grid}
[data-kode-panel-row]:is(:hover,:has(:focus-visible),[data-kode-removing],[data-kode-remove-failed]):has(>.kode-panel-remove) [data-row-part=lines]{-webkit-mask-image:linear-gradient(to left,transparent 0 20px,#000 32px);mask-image:linear-gradient(to left,transparent 0 20px,#000 32px)}
.kode-panel-remove:not([aria-disabled=true]):hover{color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover)}}
@media(hover:none){[data-kode-panel-row]>.kode-panel-remove{display:inline-grid;position:static}}
@media(hover:none){[data-kode-panel-row]>[data-row-part=trailing]:has(button){position:static;top:auto;right:auto;transform:none;opacity:1;pointer-events:auto}}
@media(hover:none){[data-kode-panel-row]>[data-row-part=trailing][data-split-chevron]:has(button){position:absolute;top:50%;right:2px;transform:translateY(-50%);opacity:0;pointer-events:none}[data-kode-panel-row]:has(.kode-panel-split-chevron[aria-expanded=true])>[data-row-part=trailing][data-split-chevron]:has(button){opacity:1;pointer-events:auto}}
@media(prefers-reduced-motion:reduce){[data-kode-panel-row]>[data-row-part=trailing]{transition:none}}
.kode-panel-row-error{padding:0 6px 4px 30px}
[data-kode-panel-row][data-kode-compact] [data-row-part=content]{flex:0 1 auto}
[data-kode-panel-row][data-kode-compact] [data-row-part=content]{min-width:2em}
.kode-sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.kode-relay-icon{position:relative;display:inline-flex;color:var(--dsw-alias-label-secondary)}
/* Relay outcome corner: unified 8px badge, 1.5px panel-colour seam and 5px glyph matching the MR/TAPD badges. */
.kode-relay-badge{position:absolute;bottom:-2.5px;right:-2.5px;width:8px;height:8px;box-sizing:border-box;display:grid;place-items:center;border-radius:50%;corner-shape:round;background:var(--kode-badge);box-shadow:0 0 0 1.5px var(--kode-badge-seam,var(--dsw-alias-bg-layer-1))}
.kode-relay-badge::after{content:'';width:5px;height:5px;background:center/contain no-repeat var(--kode-glyph,none)}
.kode-relay-badge[data-badge=reply]{--kode-badge:#1a7f37;--kode-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.3 1 .9 2.4l1.4 1.4' stroke-width='1.1'/%3E%3Cpath d='M1 2.4h2.3A1.7 1.7 0 0 1 5 4.1v.9' stroke-width='1.1'/%3E%3C/svg%3E")}
.kode-relay-badge[data-badge=unknown]{--kode-badge:#bf8700;--kode-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 2.1a1 1 0 1 1 1.5.85c-.35.2-.5.45-.5.8' stroke-width='1.1'/%3E%3Ccircle cx='3' cy='5.05' r='.45' fill='white' stroke='none'/%3E%3C/svg%3E")}
.kode-relay-badge[data-badge=fail]{--kode-badge:#cf222e;--kode-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 6' fill='none' stroke='white' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.6 1.6l2.8 2.8M4.4 1.6 1.6 4.4' stroke-width='1.3'/%3E%3C/svg%3E")}
.kode-relay-badge[data-badge=ring]{--kode-badge:var(--kode-badge-seam,var(--dsw-alias-bg-layer-1));--kode-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8' fill='none' stroke='%23bf8700' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='4' cy='4' r='3.25' stroke-width='1.35'/%3E%3Cpath d='M4 2.2V4l1.2.75' stroke-width='1.2'/%3E%3C/svg%3E")}.kode-relay-badge[data-badge=ring]::after{width:8px;height:8px}
body[data-ds-dark-theme] .kode-relay-badge[data-badge=reply]{--kode-badge:#3fb950}body[data-ds-dark-theme] .kode-relay-badge[data-badge=unknown]{--kode-badge:#d29922}body[data-ds-dark-theme] .kode-relay-badge[data-badge=fail]{--kode-badge:#f85149}
body[data-ds-dark-theme] .kode-relay-badge[data-badge=ring]{--kode-glyph:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8' fill='none' stroke='%23d29922' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='4' cy='4' r='3.25' stroke-width='1.35'/%3E%3Cpath d='M4 2.2V4l1.2.75' stroke-width='1.2'/%3E%3C/svg%3E")}
.kode-panel-meta{color:var(--dsw-alias-label-tertiary)}
.kode-panel-fold-bar{display:flex;align-items:center;gap:4px;min-width:0}
.kode-panel-fold-bar>[data-slot-factory]>[data-session-panel-row=fold],.kode-panel-fold-bar>[data-session-panel-row=fold]{flex:1 1 auto;min-width:0}
.kode-panel-fold-collapse{flex:none;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer}
@media(hover:hover){.kode-panel-fold-collapse:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.kode-panel-fold-collapse:active{background:var(--dsw-alias-interactive-bg-active)}
.kode-panel-fold-collapse:focus-visible{color:var(--dsw-alias-label-secondary);outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
[data-kode-panel-row][data-kode-compact] [data-row-part=detail]{width:100%;min-width:0;max-width:none;justify-self:end;text-align:right}
[data-kode-panel-row][data-kode-compact]:has(.kode-pa-switch)>[data-row-part=body]{align-items:center;height:28px;min-height:28px;padding:0}
[data-kode-panel-row][data-kode-compact]:has(.kode-pa-switch)>[data-row-part=body]>[data-row-part=icon]{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}
[data-kode-panel-row][data-kode-compact]:has(.kode-pa-switch) [data-row-part=lines]{align-items:center}
[data-kode-panel-row][data-kode-compact]:has(.kode-pa-switch) .kode-panel-split-toggle{align-items:center;line-height:20px}
[data-kode-panel-row][data-kode-compact]:has(.kode-pa-switch) [data-row-part=detail]{display:inline-flex;align-items:center;justify-content:flex-end;line-height:0}
[data-kode-panel-row][data-kode-compact] [data-row-part=detail]:has(>.kode-relay-peer){min-width:min(7em,45%);font-size:12px;color:var(--dsw-alias-label-secondary)}
/* B: a quiet From / To label keeps the direction readable next to the peer; the name alone truncates. */
.kode-relay-peer{display:flex;justify-content:flex-end;align-items:center;gap:4px;min-width:0}
.kode-relay-dir{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.kode-relay-peer-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;border-radius:50%;corner-shape:round;overflow:hidden}
.kode-relay-peer-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-relay-peer-link{position:relative;z-index:1;display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;box-sizing:border-box;padding:1px 5px 1px 3px;margin:-2px -6px -2px -4px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;text-align:left;cursor:pointer;text-decoration:none;transition:background 120ms ease,border-color 120ms ease,color 120ms ease}
@media(hover:hover){.kode-relay-peer-link:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}}
.kode-relay-peer-link:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-relay-peer-link.is-inline{padding:1px 6px 1px 3px;margin:-2px 0 -2px -4px}
.kode-relay-peer-link.is-inline>strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.kode-relay-peer-ext{flex:none;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary);opacity:0;transition:opacity 120ms ease,transform 120ms ease}
@media(hover:hover){.kode-relay-peer-link:hover>.kode-relay-peer-ext,.kode-relay-peer-link:focus-visible>.kode-relay-peer-ext{opacity:1;transform:translate(1px,-1px);color:var(--dsw-alias-label-secondary)}}
@media(hover:none){.kode-relay-peer-ext{opacity:.75}}
/* U1, shared with Palm's device details: no fill; a hairline under the row icon's centre; text starts at the row title's edge (6 + 16 + 8 = 30px). */
.kode-panel-detail{display:grid;gap:6px;min-width:0;margin:0 0 6px 13px;padding:2px 8px 4px 16px;border-left:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere;animation:kode-detail-open 140ms cubic-bezier(.2,0,0,1)}
@keyframes kode-detail-open{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.kode-panel-detail{animation:none}}
[data-kode-panel-row] [data-row-part=icon]:has(>.kode-agent-avatar){width:auto;height:auto;flex:none}
[data-kode-panel-row] .kode-agent-avatar{position:relative;overflow:visible}
[data-kode-panel-row] [data-row-part=lines]{min-width:0}
[data-kode-panel-row] [data-row-part=content],[data-kode-panel-row] [data-row-part=detail]{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-session-identity{display:grid;min-width:0;padding:4px 0 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);margin-bottom:2px}
.kode-environment-identity{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0;padding:0 6px;container-type:inline-size}
.kode-identity-avatar{display:inline-flex;flex:none}
/* Keep compact CJK [设置][交接] pills inline from 280px panels up (252px inner row: 32 + 10 + 76 + 10 + 122 = 250px), while wider localized labels such as English [Settings][Handoff] (~167px) still wrap below ~323px instead of squeezing the name/type column. */
.kode-identity-lines{display:grid;flex:1 1 76px;min-width:0}
.kode-identity-name{display:flex;align-items:center;gap:2px;min-width:0}
.kode-identity-name>strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;line-height:20px}
.kode-identity-edit{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px;border-radius:5px;color:var(--dsw-alias-label-tertiary);cursor:pointer}
@media(hover:hover){.kode-identity-edit:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.kode-identity-edit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
.kode-identity-type{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:17px}
.kode-identity-actions{display:inline-flex;align-items:center;gap:4px;flex:none;margin-inline-start:auto}
.kode-identity-settings-btn.kode-identity-settings-btn{flex:none;height:24px;min-height:24px;padding:0 7px;gap:4px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;font-size:12px;color:var(--dsw-alias-label-secondary)}
@media(hover:hover){.kode-identity-settings-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}
.kode-environment-handoff.kode-environment-handoff{flex:none;height:24px;min-height:24px;padding:0 8px;gap:4px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;font-size:12px}
@container(max-width:250px){.kode-environment-handoff-label,.kode-identity-settings-btn>span{display:none}.kode-environment-handoff.kode-environment-handoff,.kode-identity-settings-btn.kode-identity-settings-btn{width:24px;padding:0;justify-content:center}}
.kode-environment-project{min-width:0;margin-top:4px}
.kode-environment-project[data-git]{display:grid;gap:0}
.kode-environment-project[data-git] [data-session-panel-project] [data-row-part=content]{font-size:12px;color:var(--dsw-alias-label-secondary)}
/* Keep the native folder, full-path tooltip and directory menu; only align its parent path like compact metadata. */
.kode-environment-project [data-session-panel-project] [class$="_folder"]:has([class$="_parent"]){display:grid;grid-template-columns:minmax(0,1fr) fit-content(55%);align-items:baseline;gap:6px}
.kode-environment-project [data-session-panel-project] [class$="_name"]{min-width:0;max-width:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-environment-project [data-session-panel-project] [class$="_parent"]{width:100%;min-width:0;max-width:none;justify-self:end;overflow:hidden;text-align:right;text-overflow:ellipsis;white-space:nowrap}
/* No decorative separator: the gray parent path sits at the content's right edge. On hover-capable pointers the
   hidden More button takes no room; when it shows (hover, focus or open menu) it covers the path's end, which fades
   out beneath it (the profile card's shared fade cover). Touch keeps the native in-flow, always-visible button. */
.kode-environment-project [data-session-panel-project] [class$="_parent"]::before{content:none}
@media(hover:hover){.kode-environment-project [data-session-panel-project]>[data-row-part=menu]:not(:empty){position:absolute;top:calc(50% - 12px);right:2px;width:24px;height:24px}
.kode-environment-project [data-session-panel-project]>[data-row-part=menu] button{margin:0}
.kode-environment-project [data-session-panel-project]:is(:hover,:focus-within,:has([aria-expanded=true])):has(>[data-row-part=menu]:not(:empty)) [class$="_folder"]{-webkit-mask-image:linear-gradient(to left,transparent 0 22px,#000 34px);mask-image:linear-gradient(to left,transparent 0 22px,#000 34px)}}
.kode-environment-git{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:center;gap:8px;min-height:28px;padding:2px 6px;box-sizing:border-box;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary)}
@media(hover:hover){.kode-environment-git:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.kode-environment-git:has(code:focus-visible){outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-environment-git>svg{margin:0 auto}
.kode-environment-ref{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0}
.kode-environment-ref code{display:block;flex:1 1 10ch;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;line-height:18px}
.kode-environment-ref code:focus-visible{outline:none}
.kode-environment-kind{padding:0 4px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kode-environment-project[data-git=worktree] .kode-environment-kind{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent);color:var(--dsw-alias-label-primary)}
.kode-environment-git-toggle{position:relative;grid-template-columns:16px minmax(0,1fr) auto;width:100%;border:0;background:transparent;font:inherit;text-align:left;cursor:pointer}
.kode-environment-git-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-branch-symbol{position:relative;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}
[data-branch-dot]{position:absolute;right:-2.5px;bottom:-2.5px;width:8px;height:8px;box-sizing:border-box;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-tertiary);box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}
[data-branch-dot=running],[data-branch-dot=active],[data-branch-dot=info]{background:var(--dsw-alias-state-business-primary,#4176e6)}
[data-branch-dot=success]{background:var(--dsw-alias-state-success-primary,#22c55e)}
[data-branch-dot=warning]{background:var(--dsw-alias-state-warning-primary,#d97706)}
[data-branch-dot=danger]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-environment-git-toggle .kode-environment-ref{flex-wrap:nowrap;align-items:center;gap:6px}
.kode-environment-hint{flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-environment-hint[data-tone=active],.kode-environment-hint[data-tone=info]{color:var(--dsw-alias-state-business-primary,#2563eb)}
.kode-environment-hint[data-tone=success]{color:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-environment-hint[data-tone=warning]{color:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-environment-hint[data-tone=danger]{color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-environment-chevron{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:transform 160ms ease}
.kode-environment-git-toggle[aria-expanded=true]>.kode-environment-chevron{transform:rotate(180deg)}
.kode-branch-detail-nest.kode-session-worktree-status{padding:2px 6px 5px 15px}
.kode-branch-detail-path{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-panel-detail>p{margin:0;overflow-wrap:anywhere}
.kode-panel-markdown{min-width:0;max-block-size:12rem;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
.kode-panel-markdown>[data-markdown-variant]{min-width:0}
.kode-panel-detail .kode-panel-markdown>[data-markdown-variant]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-panel-markdown pre{max-width:100%;overflow:auto}
.kode-panel-markdown :not(pre)>code{overflow-wrap:anywhere}
@media(max-width:520px){.kode-panel-detail{padding-inline-start:8px}.kode-panel-markdown{max-block-size:8rem}}
.kode-subagent-trigger{gap:5px;padding-inline:6px;font-variant-numeric:tabular-nums}
.kode-subagent-menu-item{display:flex;flex-direction:column;gap:2px;min-width:0;max-width:220px}
.kode-subagent-menu-item>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-subagent-status{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary)}
.kode-subagent-section h4{margin:16px 0 6px;font-size:13px}
.kode-subagent-section>p{margin:0;overflow-wrap:anywhere}
.kode-subagent-section .kode-panel-markdown{max-block-size:min(40vh,24rem)}
.kode-subagent-section .kode-panel-markdown>[data-markdown-variant]{color:var(--dsw-alias-label-primary)}
.kode-subagent-section .kode-native-output{margin:0}
.kode-branch-trigger{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-width:0;max-width:100%;min-height:40px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.kode-branch-trigger>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-branch-trigger:disabled{opacity:.5;cursor:default}
.kode-branch-trigger:focus-visible,.kode-branch-option:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-branch-popup{width:min(440px,calc(100vw - 24px));padding:0!important}
.kode-branch-search{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);position:sticky;top:0;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);z-index:1}
.kode-branch-search input{min-width:0;flex:1;border:0;padding:3px 0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.kode-branch-search:focus-within{box-shadow:inset 0 -2px var(--dsw-focus-ring-color)}
.kode-branch-results{max-height:280px;overflow-y:auto;padding:4px;scrollbar-width:thin}
.kode-branch-option{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:9px 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.kode-branch-option>span{display:flex;flex-direction:column;gap:3px;min-width:0}
.kode-branch-name{font-size:13px;overflow-wrap:anywhere}
.kode-branch-option small{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.kode-branch-option:hover,.kode-branch-option[aria-checked=true]{background:var(--dsw-alias-interactive-bg-hover)}
.kode-branch-option[aria-checked=true]>svg{color:var(--dsw-alias-label-primary-bluish);flex-shrink:0}
.kode-branch-empty{margin:0;padding:24px 12px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary)}
.kode-native-input{display:block;margin:8px 0 8px 22px;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-family:var(--ds-font-family-code);font-size:12px}
.kode-native-output{padding:12px 0 4px;margin:0 0 0 22px;max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--ds-font-family-code);font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.kode-internal-stack{display:flex;flex-direction:column;gap:8px;min-width:0}
.kode-dispatch-receipt{display:inline-flex;align-items:center;justify-content:flex-start;gap:6px;box-sizing:border-box;max-width:100%;margin:4px 0;padding:5px 9px;border:1px solid var(--dsw-alias-border-l2,transparent);border-radius:999px;font-size:12px;text-align:left;color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-bg-layer-1,transparent)}
.kode-dispatch-receipt[data-state=error],.kode-dispatch-receipt[data-state=failed]{color:var(--dsw-alias-state-danger-primary,#d1453b)}
.kode-dispatch-receipt[data-state=replied]{color:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-dispatch-steps{display:inline-flex;gap:4px;margin-left:8px}
.kode-dispatch-steps>span[data-done=false]{opacity:.45}
.kode-dispatch-steps>span+span::before{content:'→';margin-right:4px;opacity:.6}
.kode-dispatch-snippet{display:inline-block;max-width:28em;margin-left:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom;font-style:italic;opacity:.8}
.kode-dispatch-receipt button{border:0;background:none;color:inherit;font:inherit;cursor:pointer;padding:0 2px}
.kode-internal-stack.is-user{align-items:flex-end}
.kode-attachment-previews{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;margin-block:4px}
.kode-attachment-previews[data-side=user]{justify-content:flex-end;text-align:right}
.kode-attachment-image{border:1px solid var(--dsw-alias-border-l2,transparent);border-radius:10px;padding:0;overflow:hidden;background:var(--dsw-alias-bg-module-platform,transparent);cursor:zoom-in;line-height:0}
.kode-attachment-image img{display:block;border-radius:9px}
.kode-attachment-video{max-width:100%;border:1px solid var(--dsw-alias-border-l2,transparent);border-radius:10px;background:#000}
.kode-attachment-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:5px 9px;border:1px solid var(--dsw-alias-border-l2,transparent);border-radius:999px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.kode-attachment-chip span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-internal-message{min-width:0;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-turn-trigger-bg,var(--dsw-alias-markdown-code-block));font-size:var(--dsh-content-font-size,14px);color:var(--dsw-alias-label-secondary)}
.kode-internal-message>summary{display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer;list-style:none;padding:12px 16px;font-size:13px}
.kode-internal-message>summary::-webkit-details-marker{display:none}
.kode-internal-message>summary:hover{background:var(--dsw-alias-interactive-bg-hover);border-radius:inherit}
.kode-internal-title{color:var(--dsw-alias-label-primary);flex-shrink:0}
.kode-internal-hint{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;color:var(--dsw-alias-label-tertiary);flex:1}
.kode-internal-message>summary>svg{flex-shrink:0}
.kode-internal-chevron{margin-left:auto}
.kode-internal-message[open]>summary>.kode-internal-chevron{transform:rotate(180deg)}
.kode-internal-message summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-internal-body{padding:12px 16px 16px 38px;min-width:0;overflow-wrap:anywhere}
.kode-internal-body>dl{margin:0;display:flex;flex-direction:column;gap:6px;font-size:13px}
.kode-internal-body>dl>div{display:flex;gap:12px;min-width:0;flex-wrap:wrap}
.kode-internal-body dt{min-width:64px;color:var(--dsw-alias-label-tertiary)}
.kode-internal-body dd{margin:0;min-width:0;flex:1;overflow-wrap:anywhere}
[class*="hoverContent"]:has(.kode-unknown-time)>[class*="hoverTime"]{display:none}
.kode-unknown-time{font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-unified-workspaces{flex:1;min-height:0;display:flex;flex-direction:column}
.kode-unified-workspaces[data-workspaces-hidden="true"]:not([data-sidebar-rail]){flex:none;max-height:100cqh}
.kode-unified-workspaces[data-workspaces-hidden="true"]:not([data-sidebar-rail])>:has(>[data-sidebar-workspace-header]){flex:none;height:auto;min-height:0}
.kode-unified-workspaces[data-workspaces-hidden="true"]:not([data-sidebar-rail]) [data-sidebar-list-area]{display:none}
.kode-unified-workspaces:not([data-sidebar-rail])>.kode-bots-section{order:var(--kode-bots-section-order,0)}
.kode-unified-workspaces:not([data-sidebar-rail])>.kode-worktrees-section{order:var(--kode-worktrees-section-order,1)}
.kode-unified-workspaces:not([data-sidebar-rail])>:has(>[data-sidebar-workspace-header]){order:var(--kode-ws-section-order,2)}
.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key]{position:relative;transition:opacity 120ms ease}
.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key][data-kode-section-dragging="true"]{opacity:.56}
.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key][data-kode-drop-edge="before"]::before,.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key][data-kode-drop-edge="after"]::after{content:"";position:absolute;left:6px;right:6px;height:2px;border-radius:2px;background:var(--dsw-alias-state-business-primary,#3d6ff5);pointer-events:none;z-index:6}
.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key][data-kode-drop-edge="before"]::before{top:-1px}
.kode-unified-workspaces:not([data-sidebar-rail])>[data-kode-section-key][data-kode-drop-edge="after"]::after{bottom:-1px}
.kode-unified-workspaces:not([data-sidebar-rail]){--workspace-toolbar-height:30px}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header]{--workspace-toolbar-height:30px;height:30px;min-height:30px;cursor:pointer;user-select:none}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header]>[class*="sectionLabel"]{flex:0 1 auto;min-width:0;font-size:12px;font-weight:500;line-height:16px}
.kode-ws-collapse-slot{flex:none;display:inline-flex;align-items:center;margin-left:2px;margin-right:auto;pointer-events:none}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header]:has([class*="searchExpanded"],[class*="sectionLabelHidden"]) .kode-ws-collapse-slot{display:none}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="searchExpanded"],.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="searchExpanded"] [class*="searchButton"]{height:28px}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="searchSlot"]:not([class*="searchSlotExpanded"]){opacity:0;pointer-events:none;transition:max-width 180ms var(--ds-ease-in-out,ease),padding-left 180ms var(--ds-ease-in-out,ease),opacity 120ms ease}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="headerActions"]:not([class*="headerActionsHidden"]){opacity:0;pointer-events:none;transition:max-width 180ms var(--ds-ease-in-out,ease),opacity 120ms ease,transform 180ms var(--ds-ease-in-out,ease),visibility 0s linear}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header]:is(:hover,:focus-within,:has([class*="searchExpanded"]),:has([class*="searchSlot"] :is([aria-expanded="true"],[data-state="open"])),:has([class*="headerActions"] :is([aria-expanded="true"],[data-state="open"]):not(.kode-ws-collapse-btn))) :is([class*="searchSlot"],[class*="headerActions"]:not([class*="headerActionsHidden"])),body:has([class*="viewOptionsMenu"]) .kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] :is([class*="searchSlot"],[class*="headerActions"]:not([class*="headerActionsHidden"])){opacity:1;pointer-events:auto}
.kode-ws-collapse-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm,6px);padding:0;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary);opacity:0;pointer-events:none;transition:opacity 120ms ease,background 120ms ease,color 120ms ease}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header]:is(:hover,:focus-within) .kode-ws-collapse-btn,.kode-ws-collapse-btn:focus-visible{opacity:1;pointer-events:auto}
.kode-ws-collapse-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-ws-collapse-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-ws-section-chevron,.kode-bots-section-chevron,.kode-worktrees-section-chevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;transition:transform 140ms ease}
.kode-ws-collapse-btn[aria-expanded=false] .kode-ws-section-chevron,.kode-bots-collapse-btn[aria-expanded=false] .kode-bots-section-chevron,.kode-worktrees-collapse-btn[aria-expanded=false] .kode-worktrees-section-chevron{transform:rotate(-90deg)}
.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="iconButton"]:hover,.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="search"]:not([class*="searchExpanded"]) [class*="searchButton"]:hover{color:var(--dsw-alias-label-primary)}
.kode-unified-workspaces [role=treeitem][data-row-key^="session:"][aria-selected=true]{background-color:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-interactive-bg-hover))}
.kode-unified-workspaces[data-kode-tree-pending] [data-sidebar-list-area]> *{display:none}
.kode-unified-workspaces[data-kode-tree-pending] [data-sidebar-list-area]::before{content:"";display:block;pointer-events:none;height:80px;margin-inline:8px;--kode-tree-bar:color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent);background:linear-gradient(var(--kode-tree-bar) 0 0) left 10px/48% 8px,linear-gradient(var(--kode-tree-bar) 0 0) 16px 38px/65% 8px,linear-gradient(var(--kode-tree-bar) 0 0) 16px 66px/52% 8px;background-repeat:no-repeat}
.kode-navigation-error{position:fixed;bottom:24px;left:50%;padding:12px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-state-error-primary);z-index:100}
.kode-remote-computer{display:inline-block;flex-shrink:0;background:currentColor;mask-size:contain;mask-repeat:no-repeat;mask-position:center;-webkit-mask-size:contain;-webkit-mask-repeat:no-repeat;-webkit-mask-position:center}
.kode-project-source{padding:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);display:flex;flex-wrap:wrap;justify-content:center;gap:12px}
.kode-project-path{width:100%;overflow-wrap:anywhere;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px}
.kode-hero-controls{flex-wrap:wrap;column-gap:6px;row-gap:4px}
.kode-hero-controls>button,.kode-hero-controls>.kode-mode-control{flex:0 1 auto;min-width:0;max-width:100%;white-space:nowrap}
.kode-hero-controls>.kode-mode-control{display:inline-flex}
.kode-hero-controls .kode-trigger{max-width:100%;white-space:nowrap;flex-shrink:0}
.kode-hero-controls .kode-trigger>svg,.kode-hero-controls .kode-trigger>.kode-hub-settings .kode-agent-row-head{flex-wrap:wrap}
[data-composer-seat]>:has(.kode-goal-bar){row-gap:0}
/* Cancel the transient line Lexical's IME sentinel adds after a trailing pasted newline (composer-height-guard.js). */
[data-input-scroll][data-kode-composer-trailing-sentinel]{margin-bottom:var(--kode-composer-sentinel-offset,0px)}
.kode-subagents-dock{position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;max-width:100%;margin:0 auto 6px;flex:none;font-size:13px;color:var(--dsw-alias-label-primary)}
.kode-subagents-pill{--kode-pill-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));--kode-pill-seam:var(--kode-pill-bg);position:relative;display:inline-flex;align-items:center;box-sizing:border-box;height:30px;max-width:min(100%,calc(100vw - 32px));padding:0 11px 0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;corner-shape:round;background:var(--kode-pill-bg);color:inherit;font:inherit;font-size:12.5px;font-weight:500;font-variant-numeric:tabular-nums;cursor:pointer;isolation:isolate;overflow:visible;box-shadow:0 2px 8px color-mix(in srgb,#000 10%,transparent);transition:border-color 160ms ease,background-color 160ms ease,box-shadow 180ms ease}
.kode-subagents-pill[data-has-avatars]{padding:0 11px 0 6px}
.kode-subagents-pill:hover,.kode-subagents-dock[data-open] .kode-subagents-pill{--kode-pill-bg:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l1))}
.kode-subagents-pill:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.kode-subagents-pill-content{position:relative;z-index:4;display:inline-flex;align-items:center;gap:7px;min-width:0;max-width:100%}
.kode-subagents-pill-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary)}
.kode-subagents-pill-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:-.005em}
.kode-subagents-pill-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform 180ms ease}
.kode-subagents-dock[data-open] .kode-subagents-pill-chevron{transform:rotate(180deg)}
/* A1 whole-pill center-symmetric aura: running uses 180° point-symmetric dual-half counter-flow; awaiting/done stay strictly stationary; failed is static red. */
.kode-subagents-pill:is([data-pill-state=running],[data-pill-state=awaiting],[data-pill-state=done],[data-pill-state=failed]){border-color:transparent}
.kode-subagents-aura-wash,.kode-subagents-aura-rim{position:absolute;inset:-1px;border-radius:999px;corner-shape:round;pointer-events:none;overflow:hidden;opacity:0;transition:opacity 200ms ease}
.kode-subagents-aura-wash{z-index:1}
.kode-subagents-aura-rim{z-index:6;box-sizing:border-box;padding:1.75px;isolation:isolate;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude}
.kode-subagents-pill[data-pill-state=running]{--kode-aura-color:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);--kode-aura-glint:#93c5fd;--kode-aura-stream:linear-gradient(90deg,rgba(59,113,232,0.369) 0.0%,rgba(67,121,235,0.442) 6.3%,rgba(79,132,239,0.544) 12.5%,rgba(91,144,243,0.653) 18.8%,rgba(103,155,248,0.758) 25.0%,rgba(117,165,249,0.850) 31.3%,rgba(128,173,250,0.920) 37.5%,rgba(134,178,251,0.965) 43.8%,rgba(137,180,251,0.980) 50.0%,rgba(134,178,251,0.965) 56.3%,rgba(128,173,250,0.920) 62.5%,rgba(117,165,249,0.850) 68.8%,rgba(103,155,248,0.758) 75.0%,rgba(91,144,243,0.653) 81.3%,rgba(79,132,239,0.544) 87.5%,rgba(67,121,235,0.442) 93.8%,rgba(59,113,232,0.369) 100.0%);--kode-aura-wash-base:linear-gradient(to top,rgba(59,113,232,.075) 0%,transparent 58%);--kode-aura-wash:linear-gradient(90deg,transparent 0%,rgba(104,156,248,.085) 50%,transparent 100%)}
body[data-ds-dark-theme] .kode-subagents-pill[data-pill-state=running]{--kode-aura-color:#5596ff;--kode-aura-glint:#cfe3ff;--kode-aura-stream:linear-gradient(90deg,rgba(85,150,255,0.369) 0.0%,rgba(95,158,255,0.442) 6.3%,rgba(109,169,255,0.544) 12.5%,rgba(124,180,255,0.653) 18.8%,rgba(138,191,255,0.758) 25.0%,rgba(152,199,255,0.850) 31.3%,rgba(163,205,255,0.920) 37.5%,rgba(170,209,255,0.965) 43.8%,rgba(172,211,255,0.980) 50.0%,rgba(170,209,255,0.965) 56.3%,rgba(163,205,255,0.920) 62.5%,rgba(152,199,255,0.850) 68.8%,rgba(138,191,255,0.758) 75.0%,rgba(124,180,255,0.653) 81.3%,rgba(109,169,255,0.544) 87.5%,rgba(95,158,255,0.442) 93.8%,rgba(85,150,255,0.369) 100.0%);--kode-aura-wash-base:linear-gradient(to top,rgba(85,150,255,.11) 0%,transparent 58%);--kode-aura-wash:linear-gradient(90deg,transparent 0%,rgba(139,192,255,.11) 50%,transparent 100%)}
.kode-subagents-pill[data-pill-state=awaiting]{--kode-aura-color:var(--dsw-alias-state-warning-primary,#d97706);--kode-aura-glint:#fde68a}
body[data-ds-dark-theme] .kode-subagents-pill[data-pill-state=awaiting]{--kode-aura-color:var(--dsw-static-amber-400,#f7ad31);--kode-aura-glint:#fef3c7}
.kode-subagents-pill[data-pill-state=done]{--kode-aura-color:var(--dsw-alias-state-success-primary,#16a34a);--kode-aura-glint:#a7f3d0}
body[data-ds-dark-theme] .kode-subagents-pill[data-pill-state=done]{--kode-aura-color:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-aura-glint:#d1fae5}
.kode-subagents-pill[data-pill-state=failed]{--kode-aura-color:var(--dsw-alias-state-error-primary,#dc2626);--kode-aura-glint:#fca5a5}
body[data-ds-dark-theme] .kode-subagents-pill[data-pill-state=failed]{--kode-aura-color:#ef4444;--kode-aura-glint:#fca5a5}
.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-wash{opacity:1;background-image:var(--kode-aura-wash-base)}
.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-wash::before{content:"";position:absolute;top:0;bottom:0;left:0;width:50%;border-radius:inherit;corner-shape:round;pointer-events:none;background-image:var(--kode-aura-wash);will-change:transform,opacity;animation:kode-aura-wash-260 2600ms linear infinite}
.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-rim{opacity:1;contain:paint}
.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-rim::before,.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-rim::after{content:"";position:absolute;inset:0 -260px;pointer-events:none;background-image:var(--kode-aura-stream);background-size:260px 100%;background-position:64px 0;background-repeat:repeat-x;--kode-half-feather:linear-gradient(to bottom,#000 0%,#000 34%,rgba(0,0,0,.72) 50%,rgba(0,0,0,.24) 62%,transparent 74%);-webkit-mask-image:var(--kode-half-feather);mask-image:var(--kode-half-feather);will-change:transform;animation:kode-aura-stream-260 2600ms linear infinite}
.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-rim::after{transform:rotate(180deg);animation-name:kode-aura-stream-260-rev}
.kode-subagents-pill[data-pill-state=awaiting]>.kode-subagents-aura-wash{opacity:1;background:radial-gradient(90% 105% at 50% 108%,color-mix(in srgb,var(--kode-aura-color) 20%,transparent) 0%,transparent 65%);animation:kode-beacon-glow-echo 2000ms ease-in-out infinite}
.kode-subagents-pill[data-pill-state=awaiting]>.kode-subagents-aura-rim{opacity:1;background:var(--kode-aura-color);-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100%25' height='100%25'%3E%3Crect x='0.875' y='0.875' rx='14.125' ry='14.125' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-dasharray='7 5.5' style='width:calc(100%25 - 1.75px);height:calc(100%25 - 1.75px)'/%3E%3C/svg%3E") 0 0/100% 100% no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100%25' height='100%25'%3E%3Crect x='0.875' y='0.875' rx='14.125' ry='14.125' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-dasharray='7 5.5' style='width:calc(100%25 - 1.75px);height:calc(100%25 - 1.75px)'/%3E%3C/svg%3E") 0 0/100% 100% no-repeat;-webkit-mask-composite:source-over;mask-composite:add;animation:kode-beacon-double 2000ms ease-in-out infinite}
.kode-subagents-pill[data-pill-state=done]>.kode-subagents-aura-wash{opacity:1;background:linear-gradient(to top,color-mix(in srgb,var(--kode-aura-color) 11%,transparent) 0%,transparent 58%);animation:kode-serene-twinkle 3600ms cubic-bezier(.45,.05,.55,.95) infinite}
.kode-subagents-pill[data-pill-state=done]>.kode-subagents-aura-rim{opacity:1;background:linear-gradient(145deg,var(--kode-aura-glint) 0%,var(--kode-aura-color) 34%,color-mix(in srgb,var(--kode-aura-color) 68%,transparent) 70%,color-mix(in srgb,var(--kode-aura-glint) 82%,var(--kode-aura-color)) 100%);animation:kode-serene-twinkle 3600ms cubic-bezier(.45,.05,.55,.95) infinite}
.kode-subagents-pill[data-pill-state=failed]>.kode-subagents-aura-wash{opacity:.75;background:linear-gradient(to top,color-mix(in srgb,var(--kode-aura-color) 10%,transparent) 0%,transparent 55%)}
.kode-subagents-pill[data-pill-state=failed]>.kode-subagents-aura-rim{opacity:.92;background:var(--kode-aura-color)}
/* B1 overlapping avatar stack: up to 3 × 20px round avatars (-6px overlap, 1.75px seam) + compact +N. Inner avatar rings are hidden to avoid fighting the pill outer aura. */
.kode-subagents-stack{position:relative;display:inline-flex;align-items:center;flex:none;padding-right:1px}
.kode-subagents-stack-slot{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px;border-radius:50%;corner-shape:round;background:var(--kode-pill-bg);box-shadow:0 0 0 1.75px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack-slot+.kode-subagents-stack-slot{margin-left:-6px}
.kode-subagents-stack-slot[data-idle-dim] .kode-agent-avatar-art,.kode-subagents-stack-slot[data-idle-dim] .kode-subagents-stack-fallback{opacity:.72;filter:saturate(.65)}
.kode-subagents-stack .kode-agent-avatar{width:20px;height:20px;border-radius:50%;corner-shape:round}
.kode-subagents-stack .kode-agent-avatar>.kode-agent-avatar-face{display:none;animation:none}
.kode-subagents-stack .kode-agent-avatar>.kode-agent-avatar-face::before{content:none;animation:none}
.kode-subagents-stack .kode-agent-avatar:not([data-avatar-state=idle])>.kode-agent-avatar-art{-webkit-mask:none;mask:none}
.kode-subagents-stack .kode-agent-avatar>.kode-agent-avatar-dot{right:-1.5px;bottom:-1.5px;width:6px;height:6px;border-radius:50%;corner-shape:round;z-index:4;box-shadow:0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack .kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-dot{background:var(--kode-pill-seam,var(--kode-pill-bg));box-shadow:inset 0 0 0 1.6px var(--kode-avatar-ring),0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack .kode-agent-avatar[data-avatar-state=failed]>.kode-agent-avatar-dot::after{display:none}
.kode-subagents-stack .kode-agent-avatar-monogram{font-size:8px;font-weight:650}
.kode-subagents-stack-fallback{position:relative;display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-secondary)}
.kode-subagents-stack-dot{position:absolute;right:-1.5px;bottom:-1.5px;width:6px;height:6px;border-radius:50%;corner-shape:round;z-index:4;pointer-events:none;box-shadow:0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack-dot[data-st=running]{background:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);animation:kode-avatar-dot-breathe 3200ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=running]{background:#5596ff}
.kode-subagents-stack-dot[data-st=awaiting]{background:var(--kode-pill-seam,var(--kode-pill-bg));box-shadow:inset 0 0 0 1.6px var(--dsw-alias-state-warning-primary,#d97706),0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg));animation:kode-beacon-double-dot 2000ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=awaiting]{box-shadow:inset 0 0 0 1.6px var(--dsw-static-amber-400,#f7ad31),0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack-dot[data-st=done]{background:var(--dsw-alias-state-success-primary,#16a34a);animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=done]{background:var(--dsw-alias-state-success-secondary,#4ed17e)}
.kode-subagents-stack-dot[data-st=failed]{background:var(--dsw-alias-state-error-primary,#dc2626)}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=failed]{background:#ef4444}
.kode-subagents-stack-overflow{position:relative;z-index:0;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:20px;height:20px;padding:0 4.5px;margin-left:-5px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-secondary);box-shadow:0 0 0 1.5px var(--kode-pill-seam,var(--kode-pill-bg));font-size:10px;font-weight:700;line-height:1}
.kode-motion-paused .kode-subagents-aura-rim,.kode-motion-paused .kode-subagents-aura-rim::before,.kode-motion-paused .kode-subagents-aura-rim::after,.kode-motion-paused .kode-subagents-aura-wash,.kode-motion-paused .kode-subagents-aura-wash::before,.kode-motion-paused .kode-subagents-stack-dot,.kode-motion-paused .kode-subagents-panel{animation-play-state:paused !important}
/* Proposal A popover panel: single-source 32px avatar status, sticky summary header + 1.5px top semantic hairline, compact sub-info tags, and hover fade-cover action. */
.kode-subagents-panel{--kode-st-running:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#3b71e8);--kode-st-awaiting:var(--dsw-alias-state-warning-primary,#d97706);--kode-st-done:var(--dsw-alias-state-success-primary,#16a34a);--kode-st-failed:var(--dsw-alias-state-error-primary,#dc2626);--kode-row-seam:var(--dsw-alias-bg-layer-1);position:absolute;bottom:calc(100% + 4px);left:50%;transform:translateX(-50%);z-index:5;box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-width:calc(100vw - 32px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--kode-float-border,var(--dsw-alias-border-l1));border-radius:var(--kode-float-radius-card,16px);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--kode-float-card-shadow,0 12px 34px color-mix(in srgb,#000 18%,transparent));animation:kode-subagents-panel-in 160ms cubic-bezier(.22,1,.36,1) both}
body[data-ds-dark-theme] .kode-subagents-panel{--kode-st-running:#5596ff;--kode-st-awaiting:var(--dsw-static-amber-400,#f7ad31);--kode-st-done:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-st-failed:#ef4444;box-shadow:var(--kode-float-card-shadow,0 14px 38px color-mix(in srgb,#000 46%,transparent))}
.kode-subagents-panel::before{content:"";position:absolute;left:16px;right:16px;top:0;height:1.5px;border-radius:99px;pointer-events:none;z-index:3;opacity:.78;background:var(--kode-panel-accent,transparent)}
.kode-subagents-panel[data-agg=running]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-running),transparent)}
.kode-subagents-panel[data-agg=awaiting]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-awaiting),transparent)}
.kode-subagents-panel[data-agg=failed]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-failed),transparent)}
.kode-subagents-panel[data-agg=done]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-done),transparent)}
@keyframes kode-subagents-panel-in{from{opacity:0;transform:translateX(-50%) translateY(6px) scale(.985)}to{opacity:1;transform:translateX(-50%) translateY(0) scale(1)}}
.kode-subagents-panel-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 12px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 92%,transparent);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.kode-subagents-panel-title{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary);white-space:nowrap}
.kode-subagents-panel-stats{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.kode-subagents-stat{display:inline-flex;align-items:center;gap:4px;height:19px;padding:0 7px;border-radius:999px;corner-shape:round;font-size:10.5px;font-weight:600;line-height:19px;font-variant-numeric:tabular-nums;white-space:nowrap;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-secondary)}
.kode-subagents-stat[data-tone=awaiting]{background:color-mix(in srgb,var(--kode-st-awaiting) 14%,transparent);color:var(--kode-st-awaiting)}
.kode-subagents-stat[data-tone=failed]{background:color-mix(in srgb,var(--kode-st-failed) 14%,transparent);color:var(--kode-st-failed)}
.kode-subagents-stat[data-tone=done]{background:color-mix(in srgb,var(--kode-st-done) 14%,transparent);color:var(--kode-st-done)}
.kode-subagents-stat[data-tone=running]{background:color-mix(in srgb,var(--kode-st-running) 14%,transparent);color:var(--kode-st-running)}
.kode-subagents-panel-body{max-height:min(360px,50vh);overflow-y:auto;overflow-x:hidden;padding:8px;scrollbar-width:thin;overscroll-behavior:contain}
.kode-subagents-group+.kode-subagents-group{margin-top:6px}
.kode-subagents-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:4px 8px 4px}
.kode-subagents-group h4{margin:0;display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.kode-subagents-group-hint{font-size:10.5px;font-weight:500;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));opacity:.85;white-space:nowrap}
.kode-subagents-row{position:relative;display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:11px;width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid transparent;border-radius:10px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.kode-subagents-row+.kode-subagents-row{margin-top:2px}
.kode-subagents-row:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 6%,transparent));--kode-row-seam:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1))}
.kode-subagents-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-subagents-row[data-state=awaiting]{background:color-mix(in srgb,var(--kode-st-awaiting) 6.5%,transparent);border-color:color-mix(in srgb,var(--kode-st-awaiting) 20%,transparent);--kode-row-seam:color-mix(in srgb,var(--kode-st-awaiting) 6.5%,var(--dsw-alias-bg-layer-1))}
.kode-subagents-row[data-state=awaiting]:hover{background:color-mix(in srgb,var(--kode-st-awaiting) 11%,transparent);--kode-row-seam:color-mix(in srgb,var(--kode-st-awaiting) 11%,var(--dsw-alias-bg-layer-1))}
.kode-subagents-row[data-state=failed]{background:color-mix(in srgb,var(--kode-st-failed) 6.5%,transparent);border-color:color-mix(in srgb,var(--kode-st-failed) 20%,transparent);--kode-row-seam:color-mix(in srgb,var(--kode-st-failed) 6.5%,var(--dsw-alias-bg-layer-1))}
.kode-subagents-row[data-state=failed]:hover{background:color-mix(in srgb,var(--kode-st-failed) 11%,transparent);--kode-row-seam:color-mix(in srgb,var(--kode-st-failed) 11%,var(--dsw-alias-bg-layer-1))}
.kode-subagents-icon{display:grid;place-items:center;flex:none;width:32px;height:32px;border-radius:9px;background:color-mix(in srgb,var(--kode-st-running) 12%,transparent);color:var(--kode-st-running)}
.kode-subagents-icon:not([data-avatar])[data-state=awaiting]{background:color-mix(in srgb,var(--kode-st-awaiting) 14%,transparent);color:var(--kode-st-awaiting)}
.kode-subagents-icon:not([data-avatar])[data-state=failed]{background:color-mix(in srgb,var(--kode-st-failed) 14%,transparent);color:var(--kode-st-failed)}
.kode-subagents-icon:not([data-avatar])[data-state=done]{background:color-mix(in srgb,var(--kode-st-done) 14%,transparent);color:var(--kode-st-done)}
.kode-subagents-icon:not([data-avatar])[data-state=idle]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);color:var(--dsw-alias-label-secondary)}
.kode-subagents-icon[data-avatar]{border-radius:0;background:none;color:var(--dsw-alias-label-primary);overflow:visible}
.kode-subagents-icon .kode-agent-avatar{position:relative;overflow:visible}
.kode-subagents-icon .kode-agent-avatar>.kode-agent-avatar-dot{box-shadow:0 0 0 1.5px var(--kode-row-seam,var(--dsw-alias-bg-layer-1))}
.kode-subagents-icon .kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-dot{background:var(--kode-row-seam,var(--dsw-alias-bg-layer-1));box-shadow:inset 0 0 0 1.75px var(--kode-avatar-ring),0 0 0 1.5px var(--kode-row-seam,var(--dsw-alias-bg-layer-1))}
.kode-subagents-icon .kode-agent-avatar-monogram{font-size:11px}
.kode-subagents-text{display:grid;gap:4px;min-width:0}
.kode-intent-title{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;overflow:hidden}
.kode-intent-detail{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.kode-intent-badge{flex:none;display:inline-flex;align-items:center;color:var(--light-ink);background:color-mix(in srgb,currentColor 11%,transparent);border:.65px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:4px;padding:0 4px;font:700 9.5px/14px system-ui;letter-spacing:.2px;white-space:nowrap}
[data-ds-dark-theme] .kode-intent-badge{color:var(--dark-ink)}
.kode-intent-samples{display:flex;gap:5px;flex-wrap:wrap;margin-top:6px}
span[data-kode-intent-slot]>span:first-child:has(+.kode-intent-title){display:none}
.kode-subagents-title{display:block;min-width:0;overflow:hidden;font-size:13px;font-weight:560;line-height:18px;color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap}
.kode-subagents-row[data-state=idle] .kode-subagents-title{font-weight:500;color:var(--dsw-alias-label-secondary)}
.kode-subagents-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-tag{display:inline-flex;align-items:center;flex:0 1 auto;height:18px;max-width:min(14em,100%);padding:0 5.5px;border-radius:5px;font-size:10.5px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-state-tag[data-state=running]{--kode-tag:var(--kode-st-running);color:var(--kode-st-running);font-weight:560;background:color-mix(in srgb,var(--kode-st-running) 14%,transparent)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-state-tag[data-state=awaiting]{--kode-tag:var(--kode-st-awaiting);color:var(--kode-st-awaiting);font-weight:600;background:color-mix(in srgb,var(--kode-st-awaiting) 16%,transparent);box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--kode-st-awaiting) 32%,transparent)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-state-tag[data-state=failed]{--kode-tag:var(--kode-st-failed);color:var(--kode-st-failed);font-weight:600;background:color-mix(in srgb,var(--kode-st-failed) 15%,transparent);box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--kode-st-failed) 30%,transparent)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-state-tag[data-state=done]{--kode-tag:var(--kode-st-done);color:var(--kode-st-done);font-weight:600;background:color-mix(in srgb,var(--kode-st-done) 15%,transparent)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-state-tag[data-state=idle]{--kode-tag:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-weight:450;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-type-tag[data-type=session]{color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 5.5%,transparent);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2,var(--dsw-alias-border-l1))}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-type-tag[data-type=subagent]{color:#6d28d9;background:rgba(124,58,237,.09);box-shadow:inset 0 0 0 .5px rgba(124,58,237,.22)}
body[data-ds-dark-theme] .kode-subagents-panel .kode-subagents-meta .kode-subagents-type-tag[data-type=subagent]{color:#b794f6;background:rgba(167,139,250,.14);box-shadow:inset 0 0 0 .5px rgba(167,139,250,.28)}
.kode-subagents-panel .kode-subagents-meta .kode-subagents-agent,.kode-subagents-panel .kode-subagents-meta .kode-subagents-model{max-width:min(16em,100%)}
.kode-subagents-stage{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.kode-subagents-trail{position:relative;display:inline-flex;align-items:center;justify-content:flex-end;gap:4px;flex:none;min-width:48px}
.kode-subagents-time{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11.5px;line-height:17px;font-variant-numeric:tabular-nums;white-space:nowrap;transition:opacity 120ms ease}
.kode-subagents-dest-hint{display:inline-flex;align-items:center;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));transition:opacity 120ms ease}
.kode-subagents-action{position:absolute;right:0;top:50%;transform:translateY(-50%) translateX(4px);opacity:0;pointer-events:none;display:inline-flex;align-items:center;gap:3px;height:24px;padding:0 8px;border-radius:7px;font-size:11px;font-weight:600;line-height:24px;white-space:nowrap;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);box-shadow:0 2px 8px color-mix(in srgb,#000 14%,transparent);transition:opacity 130ms ease,transform 130ms ease}
.kode-subagents-action[data-state=awaiting]{background:color-mix(in srgb,var(--kode-st-awaiting) 16%,var(--dsw-alias-bg-layer-1));color:var(--kode-st-awaiting);border-color:color-mix(in srgb,var(--kode-st-awaiting) 42%,transparent)}
@media(hover:hover){.kode-subagents-row:hover .kode-subagents-time,.kode-subagents-row:hover .kode-subagents-dest-hint,.kode-subagents-row:focus-visible .kode-subagents-time,.kode-subagents-row:focus-visible .kode-subagents-dest-hint{opacity:0}.kode-subagents-row:hover .kode-subagents-action,.kode-subagents-row:focus-visible .kode-subagents-action{opacity:1;transform:translateY(-50%) translateX(0)}}
@media(hover:none){.kode-subagents-action{display:none}}
@media(prefers-reduced-motion:reduce){.kode-subagents-panel,.kode-subagents-aura-rim,.kode-subagents-aura-rim::before,.kode-subagents-aura-rim::after,.kode-subagents-aura-wash,.kode-subagents-aura-wash::before,.kode-subagents-stack-dot{animation:none !important;transition:none}.kode-subagents-aura-rim::before,.kode-subagents-aura-rim::after,.kode-subagents-aura-wash::before{will-change:auto}.kode-subagents-pill,.kode-subagents-pill-chevron,.kode-subagents-row,.kode-subagents-time,.kode-subagents-dest-hint,.kode-subagents-action{transition:none}.kode-subagents-pill[data-pill-state=running]>.kode-subagents-aura-rim{opacity:.95}.kode-subagents-pill[data-pill-state=awaiting]>.kode-subagents-aura-rim{opacity:.92}.kode-subagents-pill[data-pill-state=awaiting]>.kode-subagents-aura-wash{opacity:.16}.kode-subagents-pill[data-pill-state=done]>.kode-subagents-aura-rim{opacity:.78}}
.kode-goal-bar{--kode-goal-state-color:var(--dsw-alias-label-secondary);box-sizing:border-box;width:calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));max-width:calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));margin:0 auto -1px;padding:0 var(--dsh-composer-dock-inset);flex:none;font-size:13px;color:var(--dsw-alias-label-primary)}
.kode-goal-panel{display:flex;flex-wrap:wrap;align-items:center;gap:8px;box-sizing:border-box;width:100%;min-height:36px;padding:4px 12px;border:.5px solid var(--dsw-alias-border-l1);border-bottom:none;border-radius:var(--kode-float-radius-card,16px) var(--kode-float-radius-card,16px) 0 0;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter)}
.kode-goal-status{color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kode-goal-objective{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer}
.kode-goal-objective:focus-visible{outline:2px solid var(--dsw-focus-ring-color)}
.kode-goal-actions{display:flex;align-items:center;gap:4px;flex:none;margin-left:auto}
.kode-goal-icon{display:grid;place-items:center;box-sizing:border-box;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-goal-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-goal-icon:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px}
.kode-goal-icon:disabled{cursor:default;opacity:.45}
.kode-goal-leading{display:grid;place-items:center;flex:none;color:var(--kode-goal-state-color)}
.kode-goal-bar[data-goal-status=active]{--kode-goal-state-color:var(--dsw-alias-state-business-primary)}
.kode-goal-bar[data-goal-status=complete]{--kode-goal-state-color:var(--dsw-alias-state-success-primary)}
.kode-goal-bar:is([data-goal-status=blocked],[data-goal-status=usageLimited],[data-goal-status=budgetLimited]){--kode-goal-state-color:var(--dsw-alias-state-warning-primary)}
.kode-goal-bar[data-goal-status=active] .kode-goal-panel{border-color:color-mix(in srgb,var(--kode-goal-state-color) 35%,var(--dsw-alias-border-l1))}
.kode-goal-sidebar{display:flex;flex-direction:column;gap:12px;box-sizing:border-box;height:100%;padding:12px;overflow:auto}
.kode-goal-sidebar form{display:flex;flex-direction:column;gap:12px;flex:1;min-height:0}
.kode-goal-sidebar textarea{box-sizing:border-box;width:100%;min-height:180px;flex:1;resize:vertical;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;line-height:1.6}
.kode-goal-sidebar form>button{align-self:flex-end}
.kode-goal-bar form{display:flex;flex-wrap:wrap;align-items:end;gap:8px;width:100%}
.kode-agent-avatar{flex-shrink:0}
.kode-hero-controls .kode-trigger>span:not(.kode-agent-avatar){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-hero-controls>.kode-error{flex-basis:100%;margin:0}
.kode-hero-controls .kode-mode-control .kode-trigger{flex-shrink:1;max-width:100%}
.kode-hero-controls .kode-mode-control>:is([class$="_root"],[class*="Menu_root"]),.kode-model-control>:is([class$="_root"],[class*="Menu_root"]),.kode-mode-control>:is([class$="_root"],[class*="Menu_root"]){min-width:0;max-width:100%}
@media(max-width:600px){.kode-hero-controls{row-gap:4px;column-gap:6px}.kode-hero-controls>button,.kode-hero-controls .kode-trigger{height:auto;min-height:44px;padding-inline:8px}.kode-hero-controls>.kode-agent-trigger{max-width:100%}}
.kode-host-location{gap:6px;padding:0 8px;white-space:nowrap}
.kode-workspace-menu{width:min(400px,calc(100vw - 32px));max-width:calc(100vw - 32px)}
.kode-workspace-search{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.kode-workspace-search input{font:inherit;color:var(--dsw-alias-label-primary);background:transparent;border:0;outline:none;min-width:0;width:100%}
.kode-workspace-search:focus-within{box-shadow:inset 0 -2px var(--dsw-focus-ring-color)}
.kode-workspace-caption{font-size:12px;color:var(--dsw-alias-label-secondary);padding:10px 12px 4px}
.kode-workspace-option{display:flex;flex-direction:column;gap:3px;min-width:0;max-width:310px}
.kode-workspace-option>span,.kode-workspace-option small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-workspace-option small{font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-voice-trigger{display:inline-grid;place-items:center;border:0;background:transparent;color:inherit;cursor:pointer;min-width:28px;height:28px;border-radius:6px}.kode-voice-trigger:hover,.kode-voice-trigger[aria-pressed=true]{background:var(--dsw-alias-bg-layer-1)}
.kode-permission-card{--approval-inset:clamp(12px,3%,24px);box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);gap:12px;width:calc(100% - 2 * var(--approval-inset));max-width:calc(var(--dsh-composer-card-max-width,760px) - 2 * var(--approval-inset));min-width:0;margin:8px auto;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}
.kode-permission-card>strong{font-size:14px;line-height:1.4;font-weight:600}
.kode-permission-card>pre{margin:0;padding:9px 12px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font:12px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:12em;overflow:auto}
.kode-permission-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;margin:0;padding:0;border:0;min-inline-size:0}
.kode-relay{--kode-badge-seam:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);padding:12px 16px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-size:13px;min-width:0}
.kode-relay-source{display:flex;align-items:center;gap:10px;margin-top:8px;color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}
.kode-relay summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px;padding:4px 0}
.kode-relay:has(>.kode-relay-toggle){padding:0;container-type:inline-size}
/* T2 chat relay card: line 1 icon · title · time · chevron; line 2 From/To <peer>. The detail starts at the title edge (12 + 16 + 8 = 36px). */
.kode-relay-toggle{display:grid;grid-template-columns:16px minmax(0,1fr) auto auto;align-items:start;column-gap:8px;row-gap:1px;width:100%;min-width:0;box-sizing:border-box;padding:8px 10px 8px 12px;border:0;border-radius:inherit;background:none;color:inherit;font:inherit;line-height:20px;text-align:left;cursor:pointer}
@media(hover:hover){.kode-relay-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.kode-relay-toggle>.kode-relay-icon{grid-area:1/1;margin-top:2px}
.kode-relay-toggle>.kode-relay-title{grid-area:1/2;min-width:0;font-weight:600;overflow-wrap:anywhere}
.kode-relay-toggle>.kode-relay-time{grid-area:1/3}
.kode-relay-chevron-btn{grid-area:1/4;position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin:-1px -2px 0 0;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background 120ms ease,color 120ms ease}
@media(hover:hover){.kode-relay-chevron-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.kode-relay-chevron-btn>svg{transition:transform 160ms ease}
.kode-relay-peer-line{grid-area:2/2/3/-1;display:flex;align-items:center;gap:5px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-relay-peer-label{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.kode-relay-peer-line>strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:400}
.kode-relay-time{font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-relay-peer-line>.kode-relay-time{display:none;margin-left:auto;padding-left:8px}
@container(max-width:480px){.kode-relay-toggle>.kode-relay-time{display:none}.kode-relay-peer-line>.kode-relay-time{display:inline}}
.kode-relay-problem{margin:0 0 4px;font-size:12px;color:var(--dsw-alias-state-error-primary)}
.kode-relay-problem[data-badge=unknown]{color:var(--dsw-alias-label-secondary)}
.kode-relay[data-open] .kode-relay-chevron-btn>svg,.kode-message-tool .kode-tool-heading[aria-expanded=true]>svg:last-child{transform:rotate(180deg)}
.kode-relay-detail{padding:0 12px 10px 36px}
.kode-relay-detail>.kode-panel-meta{margin:0 0 4px;font-size:12px}
.kode-relay-detail>.kode-relay-body{margin:0}
.kode-relay-body{max-block-size:320px}
.kode-relay-body>[data-markdown-variant]{color:var(--dsw-alias-label-primary)}
[data-kode-relay-highlight]{border-radius:var(--dsw-radius-lg,10px);animation:kode-relay-jump-flash 1.6s cubic-bezier(.22,1,.36,1)}
@keyframes kode-relay-jump-flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 0%,transparent)}18%{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 75%,transparent),0 0 0 6px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,transparent)}55%{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 45%,transparent),0 0 0 4px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 10%,transparent)}100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 0%,transparent)}}
@media(prefers-reduced-motion:reduce){[data-kode-relay-highlight]{animation:none;outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 70%,transparent);outline-offset:2px}}
.kode-relay-jump-notice{margin:4px 6px 2px;font-size:12px;line-height:18px}
[data-step-process-body]{--dsh-chat-flow-gap:2px}
[data-step-process-content][data-chat-flow]>:not([hidden]):not(:empty)~:not([hidden]):not(:empty){margin-top:2px}
[data-step-process-content] .kode-message-tool{padding-block:0}
[data-step-process-content] .kode-tool-heading{padding-block:2px;min-height:26px}
[data-chat-running]{padding-block:4px;font-variant-numeric:tabular-nums}
[data-chat-running]>[aria-hidden=true]{display:none}
.kode-message-tool{min-width:0;font-size:13px;padding:4px 0}
.kode-tool-heading{display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;background:none;border:0;color:var(--dsw-alias-label-primary);padding:4px 0;font:inherit;text-align:left}
.kode-tool-target{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere;line-height:1.6;padding-left:22px}
.kode-tool-detail{padding-left:22px}
.kode-relay button:focus-visible,.kode-relay summary:focus-visible,.kode-tool-heading:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-trigger{border-radius:var(--dsw-radius-sm);min-width:0;max-width:240px;height:28px;color:var(--dsw-alias-label-secondary);cursor:pointer;background:transparent;border:0;align-items:center;gap:4px;padding:0 4px 0 8px;font:inherit;font-size:13px;line-height:20px;display:inline-flex}
.kode-trigger>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-trigger svg{flex:none}
.kode-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-trigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}
.kode-agent-trigger{color:var(--dsw-alias-label-primary)}
.kode-chevron-open{transform:rotate(180deg)}
/* The native seat keeps its own 16x20 box in every state; the hidden StateDot leaves layout, so the overlay lands where the idle avatar sits. */
.kode-unified-workspaces [data-kode-status-avatar]{position:relative}
.kode-unified-workspaces [data-kode-status-avatar]>[data-state]{display:none}
.kode-status-avatar-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none}
.kode-status-avatar-body{display:inline-flex;position:relative;flex:none}
/* Session state: the artwork always fills exactly the avatar box; a 1.5px ring over a fixed 1px gap and a corner dot are absolute layers outside it
   and notch art and ring locally. Neither takes part in layout, so idle and marked avatars sit on the same pixels.
   Orthogonal lifecycle motion (v6 C1): working states (running / delegating) use 180° point-symmetric flattened-sine conic rings rotated on the GPU compositor (kode-aura-gpu-spin);
   waiting/completed states (awaiting / done) strictly stop orbiting — awaiting uses a stationary dashed ring + 2.0s double-beat beacon + hollow dot,
   done uses a stationary full emerald specular rim + 3.6s serene firefly twinkle; nothing grows. */
.kode-agent-avatar-art{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:50%}
.kode-agent-avatar-face{position:absolute;inset:-2.5px;box-sizing:border-box;border:1.5px solid transparent;border-radius:50%;pointer-events:none}
.kode-agent-avatar[data-avatar-artwork=gallery] .kode-agent-avatar-art::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2);pointer-events:none}
.kode-agent-avatar[data-avatar-artwork=gallery] img{object-fit:cover;object-position:50% 35%}
/* DSH gives every element a superellipse corner-shape; circles must opt back into round arcs or 50% renders as a squircle. */
.kode-agent-avatar-face,.kode-agent-avatar-art,.kode-agent-avatar-art::after,.kode-agent-avatar-dot{corner-shape:round}
.kode-agent-avatar[data-avatar-state=running]{--kode-avatar-ring:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);--kode-avatar-glint:#93c5fd;--kode-avatar-conic:conic-gradient(from 0deg,rgba(59,113,232,0.380) 0.0deg,rgba(67,121,235,0.452) 11.3deg,rgba(79,132,239,0.552) 22.5deg,rgba(91,144,243,0.659) 33.8deg,rgba(103,155,248,0.762) 45.0deg,rgba(116,165,249,0.852) 56.3deg,rgba(126,172,250,0.921) 67.5deg,rgba(133,177,251,0.965) 78.8deg,rgba(135,179,251,0.980) 90.0deg,rgba(133,177,251,0.965) 101.3deg,rgba(126,172,250,0.921) 112.5deg,rgba(116,165,249,0.852) 123.8deg,rgba(103,155,248,0.762) 135.0deg,rgba(91,144,243,0.659) 146.3deg,rgba(79,132,239,0.552) 157.5deg,rgba(67,121,235,0.452) 168.8deg,rgba(59,113,232,0.380) 180.0deg,rgba(67,121,235,0.452) 191.3deg,rgba(79,132,239,0.552) 202.5deg,rgba(91,144,243,0.659) 213.8deg,rgba(103,155,248,0.762) 225.0deg,rgba(116,165,249,0.852) 236.3deg,rgba(126,172,250,0.921) 247.5deg,rgba(133,177,251,0.965) 258.8deg,rgba(135,179,251,0.980) 270.0deg,rgba(133,177,251,0.965) 281.3deg,rgba(126,172,250,0.921) 292.5deg,rgba(116,165,249,0.852) 303.8deg,rgba(103,155,248,0.762) 315.0deg,rgba(91,144,243,0.659) 326.3deg,rgba(79,132,239,0.552) 337.5deg,rgba(67,121,235,0.452) 348.8deg,rgba(59,113,232,0.380) 360.0deg)}
.kode-agent-avatar[data-avatar-state=awaiting]{--kode-avatar-ring:var(--dsw-static-amber-500,#f59e0b);--kode-avatar-glint:#fde68a}
.kode-agent-avatar[data-avatar-state=done]{--kode-avatar-ring:var(--dsw-alias-state-success-primary,#22c55e);--kode-avatar-glint:#a7f3d0}
body[data-ds-dark-theme] .kode-agent-avatar[data-avatar-state=running]{--kode-avatar-ring:#5596ff;--kode-avatar-glint:#cfe3ff;--kode-avatar-conic:conic-gradient(from 0deg,rgba(85,150,255,0.380) 0.0deg,rgba(95,158,255,0.452) 11.3deg,rgba(109,169,255,0.552) 22.5deg,rgba(124,180,255,0.659) 33.8deg,rgba(138,191,255,0.762) 45.0deg,rgba(151,199,255,0.852) 56.3deg,rgba(162,205,255,0.921) 67.5deg,rgba(168,208,255,0.965) 78.8deg,rgba(171,210,255,0.980) 90.0deg,rgba(168,208,255,0.965) 101.3deg,rgba(162,205,255,0.921) 112.5deg,rgba(151,199,255,0.852) 123.8deg,rgba(138,191,255,0.762) 135.0deg,rgba(124,180,255,0.659) 146.3deg,rgba(109,169,255,0.552) 157.5deg,rgba(95,158,255,0.452) 168.8deg,rgba(85,150,255,0.380) 180.0deg,rgba(95,158,255,0.452) 191.3deg,rgba(109,169,255,0.552) 202.5deg,rgba(124,180,255,0.659) 213.8deg,rgba(138,191,255,0.762) 225.0deg,rgba(151,199,255,0.852) 236.3deg,rgba(162,205,255,0.921) 247.5deg,rgba(168,208,255,0.965) 258.8deg,rgba(171,210,255,0.980) 270.0deg,rgba(168,208,255,0.965) 281.3deg,rgba(162,205,255,0.921) 292.5deg,rgba(151,199,255,0.852) 303.8deg,rgba(138,191,255,0.762) 315.0deg,rgba(124,180,255,0.659) 326.3deg,rgba(109,169,255,0.552) 337.5deg,rgba(95,158,255,0.452) 348.8deg,rgba(85,150,255,0.380) 360.0deg)}
body[data-ds-dark-theme] .kode-agent-avatar[data-avatar-state=awaiting]{--kode-avatar-ring:var(--dsw-static-amber-400,#f7ad31);--kode-avatar-glint:#fef3c7}
body[data-ds-dark-theme] .kode-agent-avatar[data-avatar-state=done]{--kode-avatar-ring:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-avatar-glint:#d1fae5}
/* One notch centred on the dot (3px outside the avatar box less half the dot), expressed in each layer's own box. */
.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating],[data-avatar-state=awaiting],[data-avatar-state=done])>.kode-agent-avatar-face{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 + .5px) calc(100% - var(--kode-avatar-dot) / 2 + .5px),transparent calc(var(--kode-avatar-dot) / 2 + 2px),#000 calc(var(--kode-avatar-dot) / 2 + 2.5px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating],[data-avatar-state=awaiting],[data-avatar-state=done])>.kode-agent-avatar-art{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 + 3px) calc(100% - var(--kode-avatar-dot) / 2 + 3px),transparent calc(var(--kode-avatar-dot) / 2 + 2px),#000 calc(var(--kode-avatar-dot) / 2 + 2.5px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-face{border-style:dashed}
.kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-face{border-color:var(--kode-avatar-ring);animation:kode-beacon-double 2000ms ease-in-out infinite}
/* Shared hollow masked ring layer for conic orbits (running/delegating) and stationary specular emerald rim (done). */
.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating],[data-avatar-state=done])>.kode-agent-avatar-face{border:0}
.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating],[data-avatar-state=done])>.kode-agent-avatar-face::before{content:"";position:absolute;inset:0;border-radius:50%;corner-shape:round;padding:var(--kode-avatar-ring-w,1.5px);pointer-events:none;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude}
.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating])>.kode-agent-avatar-face::before{background:var(--kode-avatar-conic);will-change:transform;animation:kode-aura-gpu-spin 2990ms linear infinite}
.kode-agent-avatar[data-avatar-state=done]>.kode-agent-avatar-face::before{background:linear-gradient(145deg,var(--kode-avatar-glint) 0%,var(--kode-avatar-ring) 40%,color-mix(in srgb,var(--kode-avatar-ring) 62%,transparent) 100%);animation:kode-serene-twinkle 3600ms cubic-bezier(.45,.05,.55,.95) infinite}
/* failed: red ring plus a red corner badge whose ! is cut out of it, so an error never degrades into an unmarked idle avatar. */
.kode-agent-avatar[data-avatar-state=failed]{--kode-avatar-ring:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-agent-avatar[data-avatar-state=failed]>.kode-agent-avatar-face{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 + .5px) calc(100% - var(--kode-avatar-dot) / 2 + .5px),transparent calc(var(--kode-avatar-dot) / 2 + 2px),#000 calc(var(--kode-avatar-dot) / 2 + 2.5px));border-color:var(--kode-avatar-ring);-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-state=failed]>.kode-agent-avatar-art{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 + 3px) calc(100% - var(--kode-avatar-dot) / 2 + 3px),transparent calc(var(--kode-avatar-dot) / 2 + 2px),#000 calc(var(--kode-avatar-dot) / 2 + 2.5px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-state=failed]>.kode-agent-avatar-dot{display:grid;place-items:center}
.kode-agent-avatar[data-avatar-state=failed]>.kode-agent-avatar-dot::after{content:"";width:2px;height:5px;border-radius:1px;background:linear-gradient(to bottom,#fff 0 3px,transparent 3px 3.8px,#fff 3.8px 5px)}
/* Compact profile-card rows: an 18px face, a 0.75px gap and a 1.5px concentric ring over a unified 8px radially notched corner badge.
   done drops the outer ring while keeping the unified 8px corner dot. */
.kode-agent-avatar[data-avatar-compact]{--kode-avatar-dot:8px;--kode-avatar-dot-off:-2.5px}
.kode-agent-avatar[data-avatar-compact]>.kode-agent-avatar-face{inset:-2.25px}
.kode-agent-avatar[data-avatar-compact]>.kode-agent-avatar-dot{right:var(--kode-avatar-dot-off);bottom:var(--kode-avatar-dot-off)}
.kode-agent-avatar[data-avatar-compact]:not([data-avatar-state=idle])>.kode-agent-avatar-art{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off)) calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off)),transparent calc(var(--kode-avatar-dot) / 2 + 1.5px),#000 calc(var(--kode-avatar-dot) / 2 + 2px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-compact]:is([data-avatar-state=running],[data-avatar-state=awaiting],[data-avatar-state=failed])>.kode-agent-avatar-face{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 2.25px) calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 2.25px),transparent calc(var(--kode-avatar-dot) / 2 + 1.5px),#000 calc(var(--kode-avatar-dot) / 2 + 2px));border-color:var(--kode-avatar-ring);-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-compact]:is([data-avatar-state=running],[data-avatar-state=delegating])>.kode-agent-avatar-face{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 2.25px) calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 2.25px),transparent calc(var(--kode-avatar-dot) / 2 + 1.5px),#000 calc(var(--kode-avatar-dot) / 2 + 2px));border:0;-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-compact][data-avatar-state=done]>.kode-agent-avatar-face{display:none}
/* An unknown custom Agent has no brand icon: two letters on the face keep the row's visual anchor. */
.kode-agent-avatar-monogram{display:grid;place-items:center;width:100%;height:100%;font-size:7px;font-weight:600;letter-spacing:0;line-height:1;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-module-platform)}
.kode-agent-avatar-dot{position:absolute;right:-3px;bottom:-3px;width:var(--kode-avatar-dot);height:var(--kode-avatar-dot);border-radius:50%;background:var(--kode-avatar-ring)}
.kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-dot{background:transparent;box-shadow:inset 0 0 0 1.75px var(--kode-avatar-ring);animation:kode-beacon-double-dot 2000ms ease-in-out infinite}
/* Delegating (母闲子忙): the parent is idle while a child session, subtask or watch run works.
   Iris violet (light #7C3AED / dark #A78BFA): 180° point-symmetric flattened-sine GPU spin plus a rhythmic double-core target dot. */
.kode-agent-avatar[data-avatar-state=delegating]{--kode-avatar-ring:#7c3aed;--kode-avatar-glint:#ddd6fe;--kode-avatar-core:#ffffff;--kode-avatar-conic:conic-gradient(from 0deg,rgba(124,58,237,0.380) 0.0deg,rgba(130,67,239,0.452) 11.3deg,rgba(138,80,241,0.552) 22.5deg,rgba(146,94,243,0.659) 33.8deg,rgba(154,107,246,0.762) 45.0deg,rgba(164,121,247,0.852) 56.3deg,rgba(171,133,249,0.921) 67.5deg,rgba(176,140,250,0.965) 78.8deg,rgba(177,142,250,0.980) 90.0deg,rgba(176,140,250,0.965) 101.3deg,rgba(171,133,249,0.921) 112.5deg,rgba(164,121,247,0.852) 123.8deg,rgba(154,107,246,0.762) 135.0deg,rgba(146,94,243,0.659) 146.3deg,rgba(138,80,241,0.552) 157.5deg,rgba(130,67,239,0.452) 168.8deg,rgba(124,58,237,0.380) 180.0deg,rgba(130,67,239,0.452) 191.3deg,rgba(138,80,241,0.552) 202.5deg,rgba(146,94,243,0.659) 213.8deg,rgba(154,107,246,0.762) 225.0deg,rgba(164,121,247,0.852) 236.3deg,rgba(171,133,249,0.921) 247.5deg,rgba(176,140,250,0.965) 258.8deg,rgba(177,142,250,0.980) 270.0deg,rgba(176,140,250,0.965) 281.3deg,rgba(171,133,249,0.921) 292.5deg,rgba(164,121,247,0.852) 303.8deg,rgba(154,107,246,0.762) 315.0deg,rgba(146,94,243,0.659) 326.3deg,rgba(138,80,241,0.552) 337.5deg,rgba(130,67,239,0.452) 348.8deg,rgba(124,58,237,0.380) 360.0deg)}
body[data-ds-dark-theme] .kode-agent-avatar[data-avatar-state=delegating]{--kode-avatar-ring:#a78bfa;--kode-avatar-glint:#f5f3ff;--kode-avatar-core:#ede9fe;--kode-avatar-conic:conic-gradient(from 0deg,rgba(167,139,250,0.380) 0.0deg,rgba(172,147,251,0.452) 11.3deg,rgba(180,158,251,0.552) 22.5deg,rgba(188,169,252,0.659) 33.8deg,rgba(195,180,253,0.762) 45.0deg,rgba(202,188,253,0.852) 56.3deg,rgba(208,194,254,0.921) 67.5deg,rgba(211,198,254,0.965) 78.8deg,rgba(212,199,254,0.980) 90.0deg,rgba(211,198,254,0.965) 101.3deg,rgba(208,194,254,0.921) 112.5deg,rgba(202,188,253,0.852) 123.8deg,rgba(195,180,253,0.762) 135.0deg,rgba(188,169,252,0.659) 146.3deg,rgba(180,158,251,0.552) 157.5deg,rgba(172,147,251,0.452) 168.8deg,rgba(167,139,250,0.380) 180.0deg,rgba(172,147,251,0.452) 191.3deg,rgba(180,158,251,0.552) 202.5deg,rgba(188,169,252,0.659) 213.8deg,rgba(195,180,253,0.762) 225.0deg,rgba(202,188,253,0.852) 236.3deg,rgba(208,194,254,0.921) 247.5deg,rgba(211,198,254,0.965) 258.8deg,rgba(212,199,254,0.980) 270.0deg,rgba(211,198,254,0.965) 281.3deg,rgba(208,194,254,0.921) 292.5deg,rgba(202,188,253,0.852) 303.8deg,rgba(195,180,253,0.762) 315.0deg,rgba(188,169,252,0.659) 326.3deg,rgba(180,158,251,0.552) 337.5deg,rgba(172,147,251,0.452) 348.8deg,rgba(167,139,250,0.380) 360.0deg)}
.kode-agent-avatar[data-avatar-state=delegating]>.kode-agent-avatar-face{border:0}
.kode-agent-avatar[data-avatar-state=delegating]>.kode-agent-avatar-dot{display:grid;place-items:center;animation:kode-avatar-dot-breathe 2600ms ease-in-out infinite}
.kode-agent-avatar[data-avatar-state=delegating]>.kode-agent-avatar-dot::before{content:"";width:38%;height:38%;min-width:2.2px;min-height:2.2px;border-radius:50%;corner-shape:round;background:var(--kode-avatar-core);animation:kode-avatar-core-pulse 2600ms ease-in-out infinite}
/* Large profile-card / nameplate avatars (e.g. 72px): proportional 2.5px ring over a 1.5px outer gap,
   and a 16px status dot tucked onto the 45° circular rim with matching art & ring notches. */
.kode-agent-avatar[data-avatar-size=lg],.kode-bot-nameplate-avatar>.kode-agent-avatar{--kode-avatar-dot:16px;--kode-avatar-dot-off:2px;--kode-avatar-ring-w:2.5px}
.kode-agent-avatar[data-avatar-size=lg]>.kode-agent-avatar-face,.kode-bot-nameplate-avatar>.kode-agent-avatar>.kode-agent-avatar-face{inset:-4px;border-width:var(--kode-avatar-ring-w)}
.kode-agent-avatar[data-avatar-size=lg][data-avatar-state=delegating]>.kode-agent-avatar-face,.kode-bot-nameplate-avatar>.kode-agent-avatar[data-avatar-state=delegating]>.kode-agent-avatar-face{border:0}
.kode-agent-avatar[data-avatar-size=lg]>.kode-agent-avatar-dot,.kode-bot-nameplate-avatar>.kode-agent-avatar>.kode-agent-avatar-dot{right:var(--kode-avatar-dot-off);bottom:var(--kode-avatar-dot-off)}
.kode-agent-avatar[data-avatar-size=lg][data-avatar-state=awaiting]>.kode-agent-avatar-dot,.kode-bot-nameplate-avatar>.kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-dot{box-shadow:inset 0 0 0 2.25px var(--kode-avatar-ring)}
.kode-agent-avatar[data-avatar-size=lg]:not([data-avatar-state=idle])>.kode-agent-avatar-art,.kode-bot-nameplate-avatar>.kode-agent-avatar:not([data-avatar-state=idle])>.kode-agent-avatar-art{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off)) calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off)),transparent calc(var(--kode-avatar-dot) / 2 + 2.5px),#000 calc(var(--kode-avatar-dot) / 2 + 3px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-size=lg]:not([data-avatar-state=idle])>.kode-agent-avatar-face,.kode-bot-nameplate-avatar>.kode-agent-avatar:not([data-avatar-state=idle])>.kode-agent-avatar-face{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 4px) calc(100% - var(--kode-avatar-dot) / 2 - var(--kode-avatar-dot-off) - 4px),transparent calc(var(--kode-avatar-dot) / 2 + 2.5px),#000 calc(var(--kode-avatar-dot) / 2 + 3px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-agent-avatar[data-avatar-state=running]>.kode-agent-avatar-dot{animation:kode-avatar-dot-breathe 3200ms ease-in-out infinite}
.kode-agent-avatar[data-avatar-state=done]>.kode-agent-avatar-dot{animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite}
/* v6 C1 + Plan A orthogonal keyframes: working states animate GPU transform ONLY (avatar spin + card C1 translate3d counter-flow & wash); awaiting/done animate opacity ONLY (zero rotation, zero layout growth). */
@keyframes kode-aura-stream-260{from{transform:translate3d(0,0,0)}to{transform:translate3d(260px,0,0)}}
@keyframes kode-aura-stream-260-rev{from{transform:rotate(180deg) translate3d(0,0,0)}to{transform:rotate(180deg) translate3d(260px,0,0)}}
@keyframes kode-aura-wash-260{0%{transform:translate3d(0%,0,0);opacity:0}15%{opacity:1}85%{opacity:1}100%{transform:translate3d(100%,0,0);opacity:0}}
@keyframes kode-aura-gpu-spin{from{transform:rotate(35deg) translateZ(0)}to{transform:rotate(395deg) translateZ(0)}}
@keyframes kode-beacon-double{0%,100%{opacity:.36}20%{opacity:1}36%{opacity:.56}52%{opacity:.96}76%{opacity:.4}}
@keyframes kode-beacon-glow-echo{0%,100%{opacity:.08}20%{opacity:.28}36%{opacity:.14}52%{opacity:.24}76%{opacity:.09}}
@keyframes kode-beacon-double-dot{0%,100%{opacity:.52}20%{opacity:1}36%{opacity:.7}52%{opacity:.98}76%{opacity:.56}}
@keyframes kode-serene-twinkle{0%,100%{opacity:.34}46%{opacity:.94}58%{opacity:.88}}
@keyframes kode-serene-twinkle-dot{0%,100%{opacity:.58}50%{opacity:1}}
@keyframes kode-avatar-dot-breathe{0%,100%{opacity:1}50%{opacity:.68}}
@keyframes kode-avatar-core-pulse{0%,100%{opacity:1}50%{opacity:.48}}
.kode-status-avatar-body::after{content:none}
.kode-motion-paused .kode-agent-avatar>.kode-agent-avatar-face,.kode-motion-paused .kode-agent-avatar>.kode-agent-avatar-dot,.kode-motion-paused .kode-agent-avatar>.kode-agent-avatar-face::before,.kode-motion-paused .kode-agent-avatar>.kode-agent-avatar-dot::before{animation-play-state:paused !important}
.kode-unified-workspaces [data-kode-workspace-status]{position:relative}
.kode-workspace-status{position:absolute;right:-3px;bottom:-2px;z-index:2;box-sizing:border-box;width:10px;height:10px;border:2px solid var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));border-radius:50%;corner-shape:round}
/* Plan A sidebar summary dots animate opacity only (zero layout growth) and degrade cleanly under .kode-motion-paused / reduced motion. */
.kode-workspace-status[data-status=ongoing]{background:#3b82f6;animation:kode-workspace-status-pulse 2000ms ease-in-out infinite}
.kode-workspace-status[data-status=awaiting]{background:#f0bd55;animation:kode-beacon-double-dot 2000ms ease-in-out infinite}
.kode-workspace-status[data-status=done]{background:#65c799;animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite}
.kode-bots-activity-dot{position:relative;display:inline-grid;place-items:center;flex:none;box-sizing:border-box;width:10px;height:10px;border:2px solid var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));border-radius:50%;corner-shape:round}
.kode-bots-activity-dot[data-status=ongoing]{background:#3b82f6;animation:kode-workspace-status-pulse 2000ms ease-in-out infinite}
.kode-bots-activity-dot[data-status=delegating]{--kode-ws-violet:#7c3aed;--kode-ws-violet-core:#ffffff;background:var(--kode-ws-violet);animation:kode-workspace-delegating-calm 2800ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-bots-activity-dot[data-status=delegating]{--kode-ws-violet:#a78bfa;--kode-ws-violet-core:#ede9fe}
.kode-bots-activity-dot[data-status=delegating]::before{content:"";width:2.2px;height:2.2px;border-radius:50%;corner-shape:round;background:var(--kode-ws-violet-core)}
.kode-bots-activity-dot[data-status=awaiting]{background:#f0bd55;animation:kode-beacon-double-dot 2000ms ease-in-out infinite}
.kode-bots-activity-dot[data-status=done]{background:#65c799;animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite}
.kode-motion-paused .kode-workspace-status,.kode-motion-paused .kode-workspace-status[data-status],.kode-motion-paused .kode-bots-activity-dot[data-status]{animation-play-state:paused}
.kode-pending-badge{box-sizing:border-box;flex:0 1 auto;min-width:0;max-width:min(56%,112px);overflow:hidden;text-overflow:ellipsis;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:15px;padding:0 2px;border:0;border-radius:999px;background:transparent;color:#a84b06;font-size:10.5px;font-weight:600;line-height:14px;white-space:nowrap}
.kode-pending-badge::before{content:"";width:5.5px;height:5.5px;border-radius:50%;background:currentColor;flex:none}
body[data-ds-dark-theme] .kode-pending-badge{border-color:transparent;background:transparent;color:#fbbf48}
.kode-pending-badge[data-kind=plan-review],.kode-pending-badge[data-kind=question]{border-color:transparent;background:transparent;color:#a84b06}
body[data-ds-dark-theme] .kode-pending-badge[data-kind=plan-review],body[data-ds-dark-theme] .kode-pending-badge[data-kind=question]{border-color:transparent;background:transparent;color:#fbbf48}
.kode-bot-row.has-banner .kode-pending-badge,.kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],.kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{padding:0 5px;border:.5px solid rgba(217,119,6,.42);background:color-mix(in srgb,rgba(255,255,255,.96) 88%,#f59e0b);color:#92400e;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.kode-bot-row.has-banner .kode-pending-badge::before,.kode-bots-list.is-rail .kode-bot-rail-item>.kode-pending-badge::before{display:none}
body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge,body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{border-color:rgba(247,173,49,.42);background:color-mix(in srgb,rgba(17,19,24,.94) 84%,#f7ad31);color:#fbbf48}
[data-row-key^="session:"] span:has(.kode-pending-badge)>span[aria-hidden="true"]:first-child{display:none}
.kode-pending-badge[role=button]{cursor:pointer}
button.kode-pending-badge{font-family:inherit;cursor:pointer}
button.kode-pending-badge:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
@keyframes kode-workspace-status-pulse{0%,100%{opacity:1}50%{opacity:.55}}
@keyframes kode-workspace-delegating-calm{0%,100%{opacity:.94}50%{opacity:.52}}
@media(prefers-reduced-motion:reduce){.kode-workspace-status,.kode-workspace-status[data-status],.kode-bots-activity-dot[data-status],.kode-agent-avatar[data-avatar-state]>.kode-agent-avatar-face,.kode-agent-avatar[data-avatar-state]>.kode-agent-avatar-dot,.kode-agent-avatar[data-avatar-state]>.kode-agent-avatar-dot::before{animation:none}.kode-workspace-status,.kode-bots-activity-dot{opacity:.85}.kode-agent-avatar[data-avatar-state]>.kode-agent-avatar-face::before{animation:none}.kode-agent-avatar:is([data-avatar-state=running],[data-avatar-state=delegating])>.kode-agent-avatar-face::before{will-change:auto;opacity:.95}.kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-face{opacity:.92}.kode-agent-avatar[data-avatar-state=done]>.kode-agent-avatar-face::before{opacity:.82}}
.kode-tool-action{flex:none;white-space:nowrap}
.kode-tool-heading{width:100%;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px}
.kode-tool-heading>svg{flex:none}
.kode-tool-terminal{--dsh-content-font-size-secondary:12px;--dsh-content-font-delta-secondary:0px;font-size:12px}
.kode-tool-terminal pre,.kode-tool-terminal code{font-size:12px;line-height:1.5}
.kode-tool-summary{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-status-dot{display:block;flex:none}
.kode-motion-paused .kode-status-dot *{animation-play-state:paused}
@keyframes kode-step-complete{from{opacity:.35;transform:scale(.75)}to{opacity:1;transform:scale(1)}}
.kode-disclosure{margin:16px 0;border-top:1px solid var(--dsw-alias-border-l2);padding-top:4px;font-size:13px}
.kode-disclosure-toggle{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:44px;width:calc(100% + 16px);box-sizing:border-box;padding:10px 8px;margin:0 -8px;cursor:pointer;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-weight:500;line-height:20px;text-align:left}
.kode-disclosure-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-disclosure-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-disclosure-chevron{flex:none;color:var(--dsw-alias-label-secondary);transform:rotate(-90deg);transition:transform 160ms cubic-bezier(.16,1,.3,1)}
.kode-disclosure[data-open=true]>.kode-disclosure-toggle>.kode-disclosure-chevron{transform:rotate(0)}
.kode-disclosure-panel{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows 180ms cubic-bezier(.16,1,.3,1),opacity 120ms ease-out,visibility 0s linear 180ms}
.kode-disclosure[data-open=true]>.kode-disclosure-panel{grid-template-rows:1fr;opacity:1;visibility:visible;transition-delay:0s}
.kode-disclosure-clip{min-height:0;overflow:hidden}
.kode-disclosure-content{display:grid;gap:16px;padding:8px 0 4px}
@media(prefers-reduced-motion:reduce){.kode-status-dot *,.kode-deployment-steps li[data-status=done] .kode-deployment-state{animation:none}.kode-deployment-progress>span,.kode-disclosure-chevron,.kode-disclosure-panel{transition:none}}
.kode-worktree-trigger{gap:6px;white-space:nowrap}
.kode-worktree-base{display:flex;align-items:baseline;flex-wrap:wrap;gap:10px;margin:0 0 20px;font-size:13px;color:var(--dsw-alias-label-secondary)}
.kode-worktree-base strong{font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-worktree-base code{font-family:var(--ds-font-family-code);font-size:12px}
.kode-import-dialog{--kode-dialog-min:680px;--kode-dialog-max:960px;--kode-import-accent:var(--dsw-alias-state-business-primary,#3b71e8);--kode-import-accent-soft:color-mix(in srgb,var(--kode-import-accent) 13%,transparent);--kode-import-accent-border:color-mix(in srgb,var(--kode-import-accent) 38%,transparent);--kode-import-success:var(--dsw-alias-state-success-primary,#1a7f37);--kode-import-success-soft:color-mix(in srgb,var(--kode-import-success) 13%,transparent);--kode-import-warn:var(--dsw-alias-state-warn-primary,#b07500);--kode-import-warn-soft:color-mix(in srgb,var(--kode-import-warn) 14%,transparent);--kode-import-error:var(--dsw-alias-state-error-primary,#cf222e);--kode-import-error-soft:color-mix(in srgb,var(--kode-import-error) 12%,transparent);max-height:min(660px,calc(100dvh - 48px),100%)}
.kode-import-dialog.kode-import-dialog{box-sizing:border-box;width:min(960px,calc(100vw - 48px));min-width:min(var(--kode-dialog-min),100%);max-width:min(var(--kode-dialog-max),100%);gap:0;padding:0;border:1px solid var(--dsw-alias-border-l1)}
body[data-ds-dark-theme] .kode-import-dialog{--kode-import-accent:var(--dsw-alias-state-business-primary,#5596ff);--kode-import-success:var(--dsw-alias-state-success-primary,#3fb950);--kode-import-warn:var(--dsw-alias-state-warn-primary,#d29922);--kode-import-error:var(--dsw-alias-state-error-primary,#f85149)}
.kode-import-dialog-content{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}
.kode-import-dialog-content>:first-child{flex:none;padding:15px 20px 6px}
.kode-import-dialog-content>p{flex:none;padding:0 20px 10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-import-dialog-content>:last-child:not(:first-child){flex:1 1 auto;min-height:0;margin-top:0;padding:0;overflow:hidden}
.kode-import-shell{display:flex;flex-direction:column;flex:1 1 auto;width:100%;min-height:0;min-width:0;overflow:hidden;box-sizing:border-box;container-type:inline-size}
.kode-import-tabs{display:flex;align-items:center;gap:4px;min-width:0;max-width:100%;box-sizing:border-box;padding:2px 20px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;flex:none}
.kode-import-tabs::-webkit-scrollbar{display:none}
.kode-import-tab{position:relative;display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 10px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;white-space:nowrap;flex:none;cursor:pointer;transition:background 120ms ease,color 120ms ease,border-color 120ms ease}
.kode-import-tab:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-import-tab[data-active=true]{background:var(--dsw-alias-bg-module-platform);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font-weight:600}
.kode-import-tab[data-active=true]::after{content:"";position:absolute;left:10px;right:10px;bottom:-10px;height:2px;border-radius:2px;background:var(--kode-import-accent)}
.kode-import-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-1px}
.kode-import-tab:disabled{opacity:.55;cursor:default}
.kode-import-tab-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}
.kode-import-tab-name{overflow:hidden;text-overflow:ellipsis;max-width:140px}
.kode-import-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;box-sizing:border-box;padding:9px 20px;border-bottom:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 48%,transparent);flex:none}
.kode-import-toolbar:first-child{border-top:1px solid var(--dsw-alias-border-l2)}
.kode-import-search{position:relative;flex:1 1 240px;min-width:180px;display:flex;align-items:center}
.kode-import-search>svg{position:absolute;left:10px;color:var(--dsw-alias-label-tertiary);pointer-events:none}
.kode-import-search>input{box-sizing:border-box;width:100%;height:30px;padding:0 52px 0 30px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;transition:border-color 120ms ease,box-shadow 120ms ease}
.kode-import-search>input::placeholder{color:var(--dsw-alias-label-tertiary)}
.kode-import-search>input:focus{outline:none;border-color:var(--kode-import-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--kode-import-accent) 28%,transparent)}
.kode-import-search-clear{position:absolute;right:28px;width:18px;height:18px;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);display:inline-grid;place-items:center;font-size:12px;line-height:1;cursor:pointer}
.kode-import-search-clear:hover{color:var(--dsw-alias-label-primary)}
.kode-import-kbd{position:absolute;right:8px;display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 4px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:10px;line-height:1;pointer-events:none}
.kode-import-filters{display:inline-flex;align-items:center;gap:2px;max-width:100%;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));flex:none;overflow-x:auto;scrollbar-width:none}
.kode-import-filter-chip{height:24px;padding:0 9px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background 120ms ease,color 120ms ease}
.kode-import-filter-chip:hover{color:var(--dsw-alias-label-primary)}
.kode-import-filter-chip[data-active=true]{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}
.kode-import-filter-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-1px}
.kode-import-banner{display:flex;align-items:center;gap:8px;margin:8px 20px;padding:7px 11px;border-radius:var(--dsw-radius-md,8px);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);flex:none}
.kode-import-banner>svg{flex:none}
.kode-import-banner[data-tone=warn]{background:var(--kode-import-warn-soft);border:1px solid color-mix(in srgb,var(--kode-import-warn) 34%,transparent)}
.kode-import-banner[data-tone=warn]>svg{color:var(--kode-import-warn)}
.kode-import-banner[data-tone=error]{background:var(--kode-import-error-soft);border:1px solid color-mix(in srgb,var(--kode-import-error) 36%,transparent)}
.kode-import-banner[data-tone=error]>svg{color:var(--kode-import-error)}
.kode-import-banner-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.kode-import-retry-btn{flex:none;height:24px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer}
.kode-import-retry-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-import-table-wrap{display:flex;flex-direction:column;flex:1 1 auto;min-height:200px;min-width:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin}
.kode-import-thead,.kode-import-row,.kode-import-skel-row{display:grid;grid-template-columns:minmax(0,1.9fr) minmax(160px,1.1fr) 96px 82px 92px;align-items:center;gap:12px;padding:0 20px;box-sizing:border-box;min-width:0}
.kode-import-thead>*,.kode-import-row>*,.kode-import-skel-row>*{min-width:0;overflow:hidden}
.kode-import-thead{position:sticky;top:0;z-index:2;height:30px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);flex:none}
.kode-import-col-head{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-col-head.is-right{text-align:right}
.kode-import-sort-btn{display:inline-flex;align-items:center;gap:3px;min-width:0;max-width:100%;overflow:hidden;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;white-space:nowrap;cursor:pointer}
.kode-import-sort-btn>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.kode-import-sort-btn:hover{color:var(--dsw-alias-label-primary)}
.kode-import-sort-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-1px;border-radius:4px}
.kode-import-sort-btn.is-right{justify-content:flex-end;width:100%}
.kode-import-sort-arrow{flex:none;color:var(--kode-import-accent);font-size:10.5px;line-height:1}
.kode-import-tbody{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}
.kode-import-row{width:100%;height:39px;border-bottom:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));background:transparent;cursor:pointer;transition:background 90ms ease}
.kode-import-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-import-row[data-active=true]{background:var(--kode-import-accent-soft)}
.kode-import-cell-title{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.kode-import-row-title{flex:1 1 auto;min-width:0;font-size:12.8px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-tag{display:inline-flex;align-items:center;gap:4px;height:18px;max-width:48%;padding:0 6px;border-radius:5px;font-size:10.5px;font-weight:600;line-height:18px;white-space:nowrap;overflow:hidden;flex:0 0 auto}
.kode-import-tag[data-tone=imported]{background:var(--kode-import-accent-soft);color:var(--kode-import-accent)}
.kode-import-tag[data-tone=running]{background:var(--kode-import-success-soft);color:var(--kode-import-success)}
.kode-import-tag[data-tone=archived]{background:var(--kode-import-warn-soft);color:var(--kode-import-warn)}
.kode-import-live-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}
.kode-import-cell-cwd{display:flex;align-items:center;min-width:0;overflow:hidden;white-space:nowrap;font-size:11.8px;line-height:18px}
.kode-import-cwd-parent{flex:0 1 auto;min-width:0;max-width:38%;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary)}
.kode-import-cwd-leaf{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary);font-weight:500}
.kode-import-cell-id{min-width:0;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-cell-time{min-width:0;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-cell-act{display:flex;justify-content:flex-end;min-width:0;overflow:hidden}
.kode-import-row-btn{height:25px;max-width:100%;padding:0 9px;border-radius:6px;font:inherit;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);transition:background 110ms ease,color 110ms ease,border-color 110ms ease}
.kode-import-row-btn[data-kind=import]{border-color:var(--kode-import-accent-border);background:var(--kode-import-accent-soft);color:var(--kode-import-accent)}
.kode-import-row-btn[data-kind=import]:hover:not(:disabled){background:var(--kode-import-accent);border-color:var(--kode-import-accent);color:#fff}
.kode-import-row-btn[data-kind=open]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-import-row-btn[data-kind=unarchive]{border-color:color-mix(in srgb,var(--kode-import-warn) 42%,transparent);background:var(--kode-import-warn-soft);color:var(--kode-import-warn)}
.kode-import-row-btn[data-kind=unarchive]:hover:not(:disabled){background:var(--kode-import-warn);border-color:var(--kode-import-warn);color:#111}
.kode-import-row-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-1px}
.kode-import-row-btn:disabled{opacity:.5;cursor:default}
.kode-import-skeleton{display:flex;flex-direction:column}
.kode-import-skel-row{height:39px;border-bottom:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.kode-import-skel-right{display:flex;justify-content:flex-end}
.kode-import-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:180px;padding:28px 24px;gap:10px}
.kode-import-empty-icon{color:var(--kode-import-error)}
.kode-import-empty-title{margin:0;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);max-width:420px}
.kode-import-empty-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.kode-import-detail-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:42px;padding:8px 20px;box-sizing:border-box;border-top:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 55%,var(--dsw-alias-bg-layer-2));flex:none;min-width:0}
.kode-import-detail-fields{display:flex;align-items:center;gap:12px;flex:1 1 auto;min-width:0;overflow:hidden}
.kode-import-detail-item{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.kode-import-detail-item.is-cwd{flex:1 1 280px;min-width:0}
.kode-import-detail-item.is-id{flex:0 1 260px;min-width:120px}
.kode-import-detail-item>svg{flex:none;color:var(--dsw-alias-label-tertiary)}
.kode-import-detail-label{flex:none;font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-tertiary)}
.kode-import-detail-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);user-select:text}
.kode-import-detail-sep{width:1px;height:14px;background:var(--dsw-alias-border-l2);flex:none}
.kode-import-copy-btn{flex:none;height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background 110ms ease,color 110ms ease,border-color 110ms ease}
.kode-import-copy-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.kode-import-copy-btn[data-copied=true]{border-color:color-mix(in srgb,var(--kode-import-success) 42%,transparent);background:var(--kode-import-success-soft);color:var(--kode-import-success)}
.kode-import-copy-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:1px}
.kode-import-copy-btn:disabled{opacity:.45;cursor:default}
.kode-import-detail-empty{font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-import-detail-right{display:inline-flex;align-items:center;gap:8px;flex:none;margin-left:auto}
.kode-import-count{font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-import-more-btn{height:24px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;font-weight:500;white-space:nowrap;cursor:pointer}
.kode-import-more-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-import-more-btn:disabled{opacity:.5;cursor:default}
@container(max-width:740px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.7fr) minmax(130px,1fr) 76px 88px;gap:10px;padding:0 16px}.kode-import-col-id{display:none}.kode-import-tabs,.kode-import-toolbar,.kode-import-detail-bar{padding-left:16px;padding-right:16px}}
@container(max-width:680px){.kode-import-detail-bar{flex-wrap:wrap;gap:6px 10px}.kode-import-detail-fields{flex:1 1 100%;flex-wrap:wrap;gap:6px 12px}.kode-import-detail-item.is-cwd{flex:1 1 220px;min-width:0}.kode-import-detail-item.is-id{flex:1 1 180px;min-width:0}.kode-import-detail-sep{display:none}}
@container(max-width:560px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 84px;gap:8px;padding:0 14px}.kode-import-col-id,.kode-import-col-time{display:none}.kode-import-tabs,.kode-import-toolbar,.kode-import-detail-bar{padding-left:14px;padding-right:14px}}
@media(max-width:720px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 84px;gap:8px;padding:0 14px}.kode-import-col-id,.kode-import-col-time{display:none}.kode-import-tabs,.kode-import-toolbar,.kode-import-detail-bar{padding-left:14px;padding-right:14px}.kode-import-detail-bar{flex-wrap:wrap;gap:6px 10px}.kode-import-detail-fields{flex:1 1 100%;flex-wrap:wrap;gap:6px 12px}.kode-import-detail-item.is-cwd{flex:1 1 220px;min-width:0}.kode-import-detail-item.is-id{flex:1 1 180px;min-width:0}.kode-import-detail-sep{display:none}}
@media(min-width:1440px){.kode-import-dialog{--kode-dialog-max:1040px;max-height:min(740px,calc(100dvh - 64px),100%)}.kode-import-dialog.kode-import-dialog{width:min(1040px,calc(100vw - 48px))}}
@media(max-width:600px){.kode-import-dialog.kode-import-dialog{width:100%;min-width:0}}
.kode-session-avatar-button{display:inline-flex;align-items:center;justify-content:center;padding:2px;background:transparent;color:inherit;border:0;border-radius:6px;cursor:pointer}
.kode-session-avatar-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-session-avatar-button:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-unified-workspaces:has([data-row-key^="workspace:"]) [data-row-key^="session:"]{padding-inline-start:calc(24px + var(--dsh-workspace-indent,0px))}
.kode-console-output{min-width:0;overflow:hidden;margin-top:8px}
.kode-agent-avatar{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dsw-alias-label-primary)}
.kode-agent-mask{display:block;width:100%;height:100%;background:currentColor;mask-size:contain;mask-repeat:no-repeat;mask-position:center;-webkit-mask-size:contain;-webkit-mask-repeat:no-repeat;-webkit-mask-position:center}
.kode-agent-avatar img{display:block;width:100%;height:100%;object-fit:contain}
.kode-agent-identity,.kode-agent-option{display:inline-flex;align-items:center;gap:8px;min-width:0}
.kode-agent-identity{max-width:200px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-agent-identity>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-lineage-parent{order:-1;display:inline-flex;align-items:center;gap:6px;min-width:0;flex:0 1 auto}
.kode-parent-crumb{display:inline-flex;align-items:center;gap:4px;flex:0 1 auto;min-width:0;max-width:170px;height:24px;padding:0 8px 0 5px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;-webkit-app-region:no-drag;transition:background 120ms ease,border-color 120ms ease,color 120ms ease}
@media(hover:hover){.kode-parent-crumb:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}}
.kode-parent-crumb:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-parent-crumb-arrow{flex:none;line-height:1}
.kode-parent-crumb-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;border-radius:50%;corner-shape:round;overflow:hidden}
.kode-parent-crumb-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-parent-crumb-sep{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1}
.kode-parent-return-tag{display:inline-flex;align-items:center;gap:2px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
span:has(>[data-slot="conversation.session.header.lineage"]){max-width:100%}
span:has(>[data-slot="conversation.session.header.lineage"])>span:first-child{max-width:100%;min-width:0;flex:0 1 auto;font-size:16px;font-weight:600;line-height:24px}
nav:has(~div > [data-slot="conversation.session.header.actions"]){flex:1 1 auto;min-width:0}
nav:has(~div > [data-slot="conversation.session.header.actions"])~div:has(>[data-slot="conversation.session.header.actions"]){margin-left:auto;padding-left:16px}
.kode-agent-option>.kode-option{flex:1}
.kode-option{display:flex;align-items:center;justify-content:space-between;gap:24px;min-width:200px}
.kode-secondary{color:var(--dsw-alias-label-tertiary);font-size:12px}
.kode-menu-note{padding:8px 12px;max-width:260px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.kode-agent-settings{max-width:720px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:12px}
.kode-agent-settings h2{margin:0;font-size:16px;font-weight:500;line-height:24px}
.kode-agent-intro{color:var(--dsw-alias-label-tertiary);margin:0;font-size:14px;line-height:22px}
.kode-agent-name{font-size:14px;font-weight:500;line-height:22px;overflow-wrap:anywhere;min-width:0}
.kode-agent-tag{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-secondary);padding:1px 6px;font-size:11px;line-height:16px;flex-shrink:0}
.kode-agent-models{min-width:0}
.kode-shared-conversation{display:flex;flex-direction:column;min-height:0;height:100%;color:var(--dsw-alias-label-primary)}
.kode-shared-conversation>header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:16px 24px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-shared-conversation>header p{margin:4px 0 0}
.kode-shared-messages{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:16px;padding:24px}
.kode-shared-composer{padding:16px 24px;border-top:1px solid var(--dsw-alias-border-l2)}
.kode-shared-composer>div:last-child{display:flex;justify-content:flex-end;gap:8px}
.kode-config-form{min-width:0}
.kode-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);margin:4px 0}
.kode-model-control{position:relative;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-model-control>.kode-error{position:absolute;bottom:32px;right:0;min-width:240px;padding:8px;background:var(--dsw-alias-bg-module-platform);border-radius:var(--dsw-radius-md)}
.kode-mode-control{display:inline-flex;align-items:center;position:relative}
@media(max-width:600px){.kode-option{min-width:180px}.kode-trigger{max-width:180px}.kode-agent-identity{max-width:32px}.kode-agent-identity>span:last-child{display:none}.kode-parent-crumb{max-width:110px}}
`
    style.textContent += `
[data-conversation-content][data-kode-scene]{
  --kode-scene-base:var(--dsw-alias-bg-base);
  --kode-scene-opacity:24%;
  --kode-scene-scrim:color-mix(in srgb,var(--kode-scene-base),transparent var(--kode-scene-opacity));
  background-image:linear-gradient(var(--kode-scene-scrim),var(--kode-scene-scrim)),var(--kode-scene-image,none);
  background-size:cover;
  background-position:center;
}
/* V-Final center reading corridor scrim (active chat only — never pollutes Hero / settling empty state):
   outer gutters follow --kode-scene-opacity so side-framed artwork stays visible, while the 20%..80% center corridor holds 96% quiet base. */
[data-conversation-content][data-content-phase="active"][data-kode-scene]:not([data-kode-scene-motion]){
  --kode-scene-corridor-edge:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent var(--kode-scene-opacity,24%));
  --kode-scene-corridor-center:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)) 96%,transparent);
  background-image:linear-gradient(90deg,var(--kode-scene-corridor-edge) 0%,var(--kode-scene-corridor-edge) 8%,var(--kode-scene-corridor-center) 20%,var(--kode-scene-corridor-center) 80%,var(--kode-scene-corridor-edge) 92%,var(--kode-scene-corridor-edge) 100%),var(--kode-scene-image,none);
}
/* Bug #5 · Plan 1 Hero empty state: zero hard edges — feathered radial center vignette so wallpaper breathes across all four corners while keeping headline & composer legible. */
[data-conversation-content][data-content-phase="hero"][data-kode-scene]:not([data-kode-scene-motion]){
  background-image:radial-gradient(ellipse 66% 64% at 50% 52%,rgba(255,255,255,.52) 0%,rgba(255,255,255,.22) 56%,transparent 100%),var(--kode-scene-image,none);
}
body[data-ds-dark-theme] [data-conversation-content][data-content-phase="hero"][data-kode-scene]:not([data-kode-scene-motion]){
  background-image:radial-gradient(ellipse 66% 64% at 50% 52%,rgba(12,15,26,.44) 0%,rgba(12,15,26,.18) 56%,transparent 100%),var(--kode-scene-image,none);
}
[data-conversation-content]:has(>.kode-scene-video){position:relative;isolation:isolate}
.kode-scene-video{position:absolute;inset:0;z-index:-1;overflow:hidden;pointer-events:none;background-color:var(--kode-scene-base,var(--dsw-alias-bg-base));background-image:var(--kode-scene-image,none);background-size:cover;background-position:center;background-repeat:no-repeat}
.kode-scene-video>video{display:block;width:100%;height:100%;object-fit:cover;opacity:1;filter:none}
.kode-scene-video>video:not([data-frame-ready]):not([data-playing="true"]){visibility:hidden}
.kode-scene-video[data-scene-mode="motion"]>video{opacity:1;filter:none;transform:translateZ(0);contain:strict}
.kode-scene-video::after{content:"";position:absolute;inset:0;z-index:1;pointer-events:none;background:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent var(--kode-scene-opacity,24%))}
.kode-scene-video[data-scene-mode="motion"]::after{--kode-scene-motion-edge:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent clamp(0%,calc(var(--kode-scene-opacity,24%) * 56 / 24),100%));--kode-scene-motion-center:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent clamp(0%,calc(var(--kode-scene-opacity,24%) * 40 / 24),100%));background:linear-gradient(90deg,var(--kode-scene-motion-edge) 0%,var(--kode-scene-motion-center) 22%,var(--kode-scene-motion-center) 78%,var(--kode-scene-motion-edge) 100%)}
body[data-ds-dark-theme] .kode-scene-video[data-scene-mode="motion"]::after{--kode-scene-motion-edge:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent clamp(0%,calc(var(--kode-scene-opacity,24%) * 62 / 24),100%));--kode-scene-motion-center:color-mix(in srgb,var(--kode-scene-base,var(--dsw-alias-bg-base)),transparent clamp(0%,calc(var(--kode-scene-opacity,24%) * 47 / 24),100%))}
[data-conversation-content][data-content-phase="hero"][data-kode-scene][data-kode-scene-motion]{background-image:none}
[data-conversation-content][data-content-phase="hero"][data-kode-scene][data-kode-scene-motion]>.kode-scene-video[data-scene-mode="motion"]::after{background:radial-gradient(ellipse 66% 64% at 50% 52%,rgba(255,255,255,.52) 0%,rgba(255,255,255,.22) 56%,transparent 100%)}
body[data-ds-dark-theme] [data-conversation-content][data-content-phase="hero"][data-kode-scene][data-kode-scene-motion]>.kode-scene-video[data-scene-mode="motion"]::after{background:radial-gradient(ellipse 66% 64% at 50% 52%,rgba(12,15,26,.44) 0%,rgba(12,15,26,.18) 56%,transparent 100%)}
/* Remove dark gradient seat band across both active chat and hero empty states whenever wallpaper is active.
   Specificity (0,4,0) / (0,4,1) strictly beats late-mounted upstream ConversationRoot .root[data-phase='active'] .composerSeat (0,3,0). */
[data-phase="active"] [data-conversation-content][data-kode-scene] [data-composer-seat],
[data-phase] [data-conversation-content][data-kode-scene] [data-composer-seat],
[data-conversation-content][data-content-phase="active"][data-kode-scene] div[data-composer-seat],
[data-conversation-content][data-content-phase="hero"][data-kode-scene] div[data-composer-seat],
[data-conversation-content][data-kode-scene] div[data-composer-seat]{background:transparent}
[data-conversation-content][data-kode-scene] [data-composer-seat] [data-composer-card]{transition:background-color 200ms ease,border-color 200ms ease,box-shadow 200ms ease}
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) [data-composer-seat] [data-composer-card]{background:rgba(255,255,255,.78);border-color:var(--kode-float-border,rgba(15,23,42,.10));box-shadow:0 12px 32px rgba(15,23,42,.10),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.94));backdrop-filter:blur(28px) saturate(180%);-webkit-backdrop-filter:blur(28px) saturate(180%)}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) [data-composer-seat] [data-composer-card]{background:rgba(20,24,36,.72);border-color:var(--kode-float-border,rgba(255,255,255,.16));box-shadow:0 14px 38px rgba(0,0,0,.42),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.22))}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] [data-composer-seat] [data-composer-card],
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card{background:var(--kode-float-composer-motion-bg,rgba(255,255,255,.92));border:1px solid var(--kode-float-border,rgba(15,23,42,.12));box-shadow:0 10px 28px rgba(15,23,42,.10),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.94));backdrop-filter:none;-webkit-backdrop-filter:none}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] [data-composer-seat] [data-composer-card],
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card{background:var(--kode-float-composer-motion-bg,rgba(20,24,36,.90));border:1px solid var(--kode-float-border,rgba(255,255,255,.16));box-shadow:0 12px 32px rgba(0,0,0,.40),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.22))}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-goal-panel{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 95%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-panel-head{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 96%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-preview .kode-preview-glass,body[data-kode-scene-motion] .kode-preview .kode-preview-glass{background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 95%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-bot-settings-topbar{background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 94%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none}
body[data-kode-scene-motion] .kode-settings-mask{backdrop-filter:none;-webkit-backdrop-filter:none}
/* DSH keeps the pinned session-panel end reserve whenever its probe carries
   [data-session-panel-reserve], even when the probe's sub-pixel width (<1px)
   leaves the docked <aside data-session-panel> unmounted. That empty gutter
   exposes the macOS frame fill as a large dark block to the right of the chat.
   Drop only the unused reserve: --dsh-chat-end-inset then returns to 0 and the
   transcript and composer recenter on their own. The rule is more specific than
   the upstream :has() rule so style order cannot undo it. */
[data-conversation-content]:has([data-chat-aside] [data-session-panel-probe][data-session-panel-reserve]):not(:has([data-chat-aside] [data-session-panel])){--dsh-chat-end-reserve:0px}
[data-kode-scene] [data-kode-user-bubble]{background:var(--dsw-specific-bubble,var(--dsw-alias-bg-module-platform));border:.5px solid transparent}
.kode-editable-avatar{display:inline-flex;position:relative;flex:none}
.kode-avatar-edit-mark{position:absolute;right:-6px;bottom:-5px;display:flex;align-items:center;justify-content:center;width:12px;height:12px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.kode-agent-settings .kode-session-avatar-button{min-width:40px;min-height:40px;padding:8px}
/* Settings hierarchy: section headings, option labels, then supporting copy. */
.kode-panel-host{width:100%;height:100%}
button:has(.kode-schedules-marker,.kode-plugins-marker)>span[aria-hidden="true"]{position:relative}
button:has(.kode-schedules-marker,.kode-plugins-marker)>span[aria-hidden="true"]>*{visibility:hidden}
button:has(.kode-schedules-marker,.kode-plugins-marker)>span[aria-hidden="true"]::before{content:"";position:absolute;top:50%;left:50%;width:${sidebarIconSize}px;height:${sidebarIconSize}px;transform:translate(-50%,-50%);background:currentColor;mask:url("data:image/svg+xml,${automationMask}") center/100% no-repeat}
button:has(.kode-plugins-marker)>span[aria-hidden="true"]::before{mask-image:url("data:image/svg+xml,${pluginMask}")}
.kode-bots-nest{display:block;align-self:stretch;min-width:0}.kode-bots-trailing{display:inline-flex;align-items:center;gap:4px}
[class*="panelEntry"]:has(.kode-bots-header-actions){position:relative}
[class*="panelEntry"]:has(.kode-bots-trailing) button[class*="panelRow"]{width:100%;padding-right:82px}
[class*="panelEntry"]:has(.kode-bots-header-actions):not(:has(>button:not([class*="panelRow"]))) button[class*="panelRow"]{padding-right:58px}
.kode-bots-glyph,.kode-bots-heart{display:inline-grid;place-items:center}
.kode-bots-chevron{display:none}
button[aria-expanded=false] .kode-bots-chevron{transform:rotate(-90deg)}
.kode-bots-settings{position:absolute;right:30px;top:50%;transform:translateY(-50%);display:grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:18px;line-height:1;cursor:pointer}
.kode-bots-settings:hover,.kode-bots-settings:focus-visible{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
@media(hover:hover){
  .kode-bots-settings{opacity:0;pointer-events:none}
  [class*="panelEntry"]:is(:hover,:focus-within)>.kode-bots-settings{opacity:1;pointer-events:auto}
  [class*="panelEntry"]:has(.kode-bots-trailing):hover .kode-bots-heart,
  [class*="panelEntry"]:has(.kode-bots-trailing):focus-within .kode-bots-heart{display:none}
  [class*="panelEntry"]:has(.kode-bots-trailing):hover .kode-bots-chevron,
  [class*="panelEntry"]:has(.kode-bots-trailing):focus-within .kode-bots-chevron{display:inline-grid}
}
.kode-bot-list-status{padding:6px 8px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-bots-list{display:flex;flex-direction:column;gap:4px;padding:0 2px 6px 4px}.kode-bot-row{position:relative;overflow:hidden;display:flex;align-items:center;gap:10px;box-sizing:border-box;width:100%;border:.5px solid transparent;background:none;padding:6px 8px;border-radius:var(--dsw-radius-md,8px);corner-shape:round;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:18px;text-align:left;cursor:pointer;transition:background 150ms ease,border-color 150ms ease,box-shadow 150ms ease,transform 140ms ease}.kode-bot-row:not(.has-banner):hover,.kode-bot-line:hover>.kode-bot-row:not(.has-banner){background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}.kode-bot-item{height:50px;min-height:50px;padding:6px 8px}.kode-bot-item.has-banner,.kode-bot-nameplate-preview.has-banner{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 70%,transparent);color:var(--dsw-alias-label-primary)}.kode-bot-item.has-banner.is-gradient,.kode-bot-nameplate-preview.has-banner.is-gradient{background:var(--kode-bot-banner-bg)}.kode-bot-item.has-banner.is-image::before,.kode-bot-nameplate-preview.has-banner.is-image::before{content:"";position:absolute;inset:0;background:var(--kode-bot-banner-img) right center/cover no-repeat;opacity:.55;-webkit-mask-image:linear-gradient(90deg,rgba(0,0,0,.18) 0%,rgba(0,0,0,.62) 48%,#000 100%);mask-image:linear-gradient(90deg,rgba(0,0,0,.18) 0%,rgba(0,0,0,.62) 48%,#000 100%);pointer-events:none;transition:opacity 160ms ease}.kode-bot-item.has-banner.is-image:hover::before{opacity:.75}.kode-bot-item.has-banner>*,.kode-bot-nameplate-preview.has-banner>*{position:relative;z-index:1}.kode-bot-avatar-frame{display:inline-flex;align-items:center;justify-content:center;flex:none;padding:2px;border-radius:50%;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-bg-base) 76%,transparent);box-shadow:0 1px 4px rgba(0,0,0,.18)}.kode-bot-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}.kode-bot-sub{font-size:11px;line-height:14px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-bot-item.has-banner .kode-bot-sub{color:color-mix(in srgb,var(--dsw-alias-label-primary) 72%,transparent)}.kode-bot-nameplate-preview-wrap{max-width:280px}.kode-bot-nameplate-preview{min-height:48px;padding:7px 10px;cursor:default}.kode-bot-banner-picker{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.kode-banner-chip{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}.kode-banner-chip[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 1px var(--dsw-alias-state-business-primary,#3d6ff5)}.kode-banner-swatch{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 80%,transparent);text-shadow:0 1px 2px rgba(0,0,0,.22)}.kode-banner-color input[type=color]{width:16px;height:16px;padding:0;border:0;border-radius:50%;corner-shape:round;background:none;cursor:pointer}.kode-wecom-card{gap:10px}.kode-wecom-auth-notice{padding:10px 12px;border-radius:var(--dsw-radius-md);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#c98a12) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#c98a12) 10%,transparent);font-size:12px}.kode-wecom-notice-text{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;line-height:1.6}.kode-wecom-controls{display:flex;flex-direction:column;gap:10px}.kode-wecom-chats{display:flex;flex-direction:column;gap:8px}.kode-wecom-chats-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kode-wecom-chats-head>strong{margin-right:auto;font-size:13px}.kode-wecom-chat-chip{display:inline-flex;align-items:center;gap:4px}.kode-wecom-discovered{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.kode-wecom-add-form{display:flex;flex-wrap:wrap;gap:8px}.kode-wecom-add-form input{flex:1 1 160px;min-width:0;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}.kode-bot-row .kode-bot-avatar{width:24px;height:24px;font-size:11px}.kode-bot-avatar-grid{max-height:200px}.kode-bot-scene-preview{position:relative;height:120px;min-height:120px}.kode-bot-scene-preview img{width:100%;height:100%;object-fit:cover}.kode-bot-scene-avatar{position:absolute;left:12px;bottom:10px;display:inline-flex;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-base);box-shadow:0 2px 8px rgba(0,0,0,.18)}.kode-bot-card.has-scene{position:relative;overflow:hidden;padding-top:76px}.kode-bot-card.has-scene::before{content:"";position:absolute;inset:0 0 auto 0;height:96px;background:var(--kode-bot-scene) center/cover no-repeat;-webkit-mask-image:linear-gradient(#000 55%,transparent);mask-image:linear-gradient(#000 55%,transparent);pointer-events:none}.kode-bot-card.has-scene>*{position:relative}.kode-bot-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}.kode-bot-tag,.kode-bot-hint{font-size:11px;color:var(--dsw-alias-label-tertiary)}.kode-bot-new{color:var(--dsw-alias-label-tertiary)}.kode-bot-line{position:relative;display:flex;align-items:center;gap:2px}.kode-bot-line>.kode-bot-row{flex:1;min-width:0}.kode-bot-session{padding:6px 8px;font-size:12px}.kode-bot-session-unread{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-accent-primary,#3d6ff5)}.kode-bot-popover-notice{display:block;width:calc(100% - 32px);margin:0 16px 12px;padding:6px 10px;border:0;border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12px;text-align:left;cursor:pointer}.kode-bot-popover-notice:hover{color:var(--dsw-alias-label-primary)}.kode-bot-release{flex:none;padding:0 4px;border:0;background:none;color:var(--dsw-alias-label-tertiary);cursor:pointer}.kode-bot-release:hover{color:var(--dsw-alias-label-primary)}.kode-bot-session-kind{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary)}.kode-bot-asset-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.kode-bot-badge{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:15px;padding:0 2px;border:.5px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#4a556c);font-size:11px;font-weight:550;line-height:14px;text-align:center;font-variant-numeric:tabular-nums}@keyframes kode-bot-pulse{50%{opacity:.3}}.kode-bot-watches{display:flex;flex-direction:column;gap:8px;margin-top:10px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l3)}.kode-bot-watches h3{margin:6px 0 0}.kode-watch-list,.kode-run-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}.kode-watch-row{display:flex;align-items:center;gap:10px}.kode-watch-row[data-enabled=false] .kode-watch-text{opacity:.55}.kode-watch-text{flex:1;min-width:0;display:flex;flex-direction:column}.kode-watch-text .kode-secondary{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-watch-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.kode-run-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform)}.kode-run-head{flex:1;min-width:0;display:flex;align-items:center;gap:8px;border:0;background:none;padding:0;color:inherit;font:inherit;text-align:left;cursor:pointer}.kode-run-status{font-size:11px;padding:0 6px;border-radius:9px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary)}.kode-run-row[data-status=completed] .kode-run-status{color:#2f9e5f}.kode-run-row[data-status=failed] .kode-run-status{color:#d1453b}.kode-run-row[data-status=needs_user] .kode-run-status{color:#c98a12}.kode-run-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-run-new{font-size:10px;color:#fff;background:#d1453b;border-radius:6px;padding:0 5px}.kode-run-body{flex-basis:100%;display:flex;flex-direction:column;gap:4px}.kode-run-body p{margin:0;white-space:pre-wrap;word-break:break-word}.kode-run-trigger{font-size:12px}
.kode-bots-page{padding:16px clamp(16px,4vw,40px) 32px;box-sizing:border-box;width:100%;margin:0 auto;height:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}.kode-bot-avatar{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:600;flex-shrink:0}.kode-bot-persona{display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}.kode-bot-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kode-bot-actions>.kode-secondary{margin-right:auto;font-family:ui-monospace,monospace}
.kode-bots-page>.kode-settings-page.kode-bots-shell{height:auto;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;max-width:940px;width:100%;margin:0 auto;padding:0 0 32px;container-type:inline-size}.kode-bots-page .kode-bots-section{display:flex;flex-direction:column;gap:10px;min-width:0}.kode-bots-section-title{margin:8px 0 0;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.kode-bots-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:20px}.kode-bots-toolbar>.kode-bot-settings-nav{margin:0}.kode-bots-toolbar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}.kode-bots-section-body{display:flex;flex-direction:column;gap:24px;min-width:0}
.kode-bot-directory-card{display:flex;flex-direction:column;gap:12px;height:100%;box-sizing:border-box;min-width:0;transition:border-color 140ms ease,box-shadow 140ms ease}.kode-bot-directory-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 40%,var(--dsw-alias-settings-card-stroke))}.kode-bot-directory-card.is-selected{border-color:var(--dsw-alias-state-business-primary,#5865f2);box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 32%,transparent)}
.kode-bot-directory-head{display:flex;align-items:flex-start;gap:12px;min-width:0}.kode-bot-directory-identity{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}.kode-bot-directory-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}.kode-bot-directory-name{font-size:15px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}.kode-bot-directory-tagline{margin:0;display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.kode-bot-count-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border:0;border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:600;line-height:18px;cursor:pointer;white-space:nowrap}.kode-bot-count-pill:hover{filter:brightness(1.06)}.kode-bot-count-pill.is-warning{background:color-mix(in srgb,#f0b232 18%,transparent);color:#c98a12}.kode-bot-count-pill.is-unread{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 16%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-bot-directory-tags{display:flex;flex-wrap:wrap;gap:6px}.kode-bot-directory-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:auto;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2)}.kode-bot-directory-stats{margin:0;min-width:0}.kode-bot-directory-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}
.kode-bots-empty-card{display:flex;flex-direction:column;align-items:flex-start;gap:8px}.kode-bots-empty-card>strong{font-size:14px;font-weight:600;line-height:20px}.kode-bots-empty-card>.kode-config-note{margin:0}
.kode-bot-create-card{display:flex;flex-direction:column;gap:10px;height:100%;box-sizing:border-box;min-width:0}.kode-bot-create-card>.kode-config-note{margin:0;flex:1}.kode-bot-create-card-head{display:flex;align-items:center;gap:10px;min-width:0}.kode-bot-create-card-head>strong{font-size:14px;font-weight:600;line-height:20px}
.kode-bot-popover{position:relative;z-index:5;width:min(360px,100%);margin-left:clamp(0px,calc(var(--kode-bot-anchor) - 180px),calc(100% - 360px));border-radius:12px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform));box-shadow:0 12px 32px rgba(0,0,0,.32),0 0 0 .5px var(--dsw-alias-border-l3);overflow:hidden;animation:kode-bot-pop .14s ease-out}@keyframes kode-bot-pop{from{opacity:0;transform:translateY(-4px)}}.kode-bot-popover.is-floating{position:fixed;z-index:120;margin-left:0;width:min(360px,calc(100vw - 16px));overflow-y:auto;overscroll-behavior:contain;box-shadow:0 16px 40px rgba(0,0,0,.44),0 0 0 .5px var(--dsw-alias-border-l2)}.kode-bot-popover-edit{display:block;cursor:pointer;outline-offset:-2px}.kode-bot-popover-edit:hover .kode-bot-nameplate-name{text-decoration:underline}.kode-bot-popover-actions{display:flex;flex-wrap:wrap;gap:6px;padding:0 16px 16px}.kode-bot-popover-actions>*{flex:1 1 auto;justify-content:center}
.kode-bot-nameplate{position:relative;min-width:0}.kode-bot-nameplate-banner{height:72px;background:var(--dsw-alias-bg-module-platform)}.kode-bot-nameplate.has-banner .kode-bot-nameplate-banner{background:var(--kode-bot-scene) center/cover no-repeat}.kode-bot-nameplate-avatar{position:absolute;left:14px;top:30px;display:inline-flex;align-items:center;justify-content:center;padding:4px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform))}.kode-bot-nameplate-body{display:flex;flex-direction:column;gap:8px;padding:46px 18px 14px}.kode-bot-nameplate-name{margin:0;font-size:18px;font-weight:700;line-height:24px}.kode-bot-nameplate-tagline{margin:-4px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px}.kode-bot-nameplate-tags{display:flex;flex-wrap:wrap;gap:6px}.kode-bot-nameplate section{display:flex;flex-direction:column;gap:4px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l3)}.kode-bot-nameplate h4{margin:0;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}.kode-bot-nameplate-about{margin:0;display:-webkit-box;-webkit-line-clamp:4;line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;font-size:13px}.kode-bot-skill-chips{display:flex;flex-wrap:wrap;gap:6px}.kode-bot-skill-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:18px}.kode-bot-skill-chip>svg{flex:none}
.kode-bot-templates-grid{margin:0;padding:0;list-style:none}.kode-bot-template-card{position:relative;display:flex;flex-direction:column;height:100%;box-sizing:border-box;padding:0;overflow:hidden;min-width:0;transition:border-color 140ms ease,transform 140ms ease}.kode-bot-template-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 40%,var(--dsw-alias-settings-card-stroke));transform:translateY(-1px)}.kode-bot-template-banner{height:44px;flex:none;background:var(--kode-bot-scene,var(--dsw-alias-bg-module-platform))}.kode-bot-template-glyph{position:absolute;left:16px;top:20px;display:grid;place-items:center;width:44px;height:44px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 3px var(--dsw-alias-settings-card-fill);font-size:16px;font-weight:700}.kode-bot-template-body{display:flex;flex-direction:column;gap:6px;padding:26px 16px 12px;flex:1;min-width:0}.kode-bot-template-body>.kode-agent-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-bot-template-body>.kode-config-note{margin:0}.kode-bot-template-tagline{line-height:18px;display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:calc(2 * 18px)}.kode-bot-template-skills{display:flex;align-items:flex-start;min-height:50px;min-width:0}.kode-bot-template-skills .kode-bot-skill-chips{gap:6px;align-content:flex-start;min-width:0}.kode-bot-template-skills .kode-bot-skill-chip{max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kode-bot-template-body>.kode-bot-template-routines{margin-top:auto}.kode-bot-template-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:auto;padding:10px 16px 14px;border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-bot-template-actions>button{flex:0 0 auto;white-space:nowrap}
.kode-bot-start{display:flex;flex-direction:column;gap:12px;width:100%;max-width:none;box-sizing:border-box}.kode-bot-start .kode-field,.kode-bot-quick-create .kode-field,.kode-bot-quick-create .kode-bot-workspaces-field{margin-bottom:0}
.kode-bot-start-home-box{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}
.kode-bot-start-home-box>.kode-settings-tag{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:2px 8px}
.kode-bot-start-home-box>.kode-config-note,.kode-bot-home-create-note,.kode-bot-workspaces-scope-note{margin:0}
.kode-bot-nav-count{font-size:11px;color:var(--dsw-alias-label-secondary)}.kode-bot-settings-pane{flex:1;min-width:0;display:flex;flex-direction:column;gap:24px;width:100%}.kode-bot-advanced{display:flex;flex-direction:column;gap:10px}.kode-bot-danger{display:flex;align-items:center;gap:12px;margin-top:12px;padding:12px;border:1px solid color-mix(in srgb,#f23f43 50%,transparent);border-radius:8px}.kode-bot-danger>span{flex:1;display:flex;flex-direction:column;gap:2px}
.kode-segmented{display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);align-self:flex-start}.kode-segmented>button{padding:4px 12px;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}.kode-segmented>button[aria-selected=true]{background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.2)}.kode-skill-search{display:flex;align-items:center;gap:8px;padding:4px 4px 4px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}.kode-skill-search input{flex:1;min-width:0;border:0;background:none;color:inherit;font:inherit;outline:none}.kode-skill-categories{flex-wrap:wrap}.kode-skill-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}.kode-skill-card{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-module-platform)}.kode-skill-icon{display:grid;place-items:center;width:32px;height:32px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 24%,transparent);font-weight:700;flex-shrink:0}.kode-skill-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}.kode-skill-desc{display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:12px}.kode-skill-stats{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bot-skills{display:flex;flex-direction:column;align-items:stretch;gap:14px;min-width:0;max-width:1080px}
/* Tabs, search and cards keep the same reading width; cards tile instead of stretching into one long bar. */
.kode-bot-skills .kode-segmented{padding:3px;gap:2px;border:.5px solid var(--dsw-alias-border-l3);border-radius:10px}
.kode-bot-skills .kode-segmented>button{padding:6px 14px;font-size:13px;line-height:20px;white-space:nowrap;transition:background 150ms ease,color 150ms ease}
.kode-bot-skills .kode-segmented>button:not([aria-selected=true]):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-bot-skills .kode-segmented>button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-bot-skills .kode-skill-search{padding:5px 6px 5px 12px;border-radius:10px;background:var(--dsw-alias-settings-card-fill)}
.kode-bot-skills .kode-skill-search input{font-size:13px;line-height:20px}
.kode-bot-skills .kode-skill-categories{display:flex;gap:8px;margin:0}
.kode-bot-skills .kode-skill-categories .kode-banner-chip{flex:none}
.kode-bot-skills .kode-skill-results{display:flex;flex-direction:column;gap:10px;min-width:0}
.kode-bot-skills .kode-skill-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,380px),1fr));gap:10px;align-items:stretch}
.kode-bot-skills .kode-skill-card{box-sizing:border-box;align-items:flex-start;gap:12px;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);min-width:0;transition:border-color 150ms ease}
.kode-bot-skills .kode-skill-icon{width:36px;height:36px;border-radius:10px;font-size:14px;color:var(--dsw-alias-label-primary)}
.kode-bot-skills .kode-skill-text{gap:4px;padding-top:1px}
.kode-bot-skills .kode-skill-text .kode-agent-name{font-size:14px;font-weight:600;line-height:20px;overflow-wrap:anywhere}
.kode-bot-skills .kode-skill-desc{font-size:12px;line-height:18px;-webkit-line-clamp:3;line-clamp:3}
.kode-bot-skills .kode-skill-stats{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-bot-skills .kode-skill-card>button{align-self:center;flex:none}
.kode-bot-skills .kode-config-note{margin:0;line-height:18px}
.kode-bot-skills>p.kode-secondary{margin:0;padding:2px}
@media(hover:hover){.kode-bot-skills .kode-skill-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 45%,var(--dsw-alias-settings-card-stroke))}}
@media(prefers-reduced-motion:reduce){.kode-bot-skills .kode-segmented>button,.kode-bot-skills .kode-skill-card{transition:none}}
/* ── Inline Chat Card: A1 BotProposalCard (100% chat prose width) ── */
.kode-bot-proposal{--kode-card-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-base,#ffffff)));--kode-card-sub-bg:var(--dsw-alias-bg-module-platform,var(--dsw-alias-card-fill,#f5f6f7));--kode-card-foot-bg:color-mix(in srgb,var(--kode-card-sub-bg) 55%,var(--kode-card-bg));--kode-card-chip-bg:var(--dsw-alias-button-ghost-active-fill,color-mix(in srgb,var(--dsw-alias-label-primary,#0f1115) 6%,var(--kode-card-bg)));--kode-card-border:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,rgba(15,23,42,.10)));--kode-card-fg:var(--dsw-alias-label-primary,#0f1115);--kode-card-fg-2:var(--dsw-alias-label-secondary,#525866);--kode-card-bot:var(--dsw-alias-state-done-primary,#7c3aed);--kode-card-bot-ink:#5b21b6;--kode-card-accent:var(--dsw-alias-state-business-primary,#3b71e8);--kode-card-accent-ink:color-mix(in srgb,var(--kode-card-accent) 68%,#1e3a8a);--kode-card-ok:var(--dsw-alias-state-success-primary,#1a7f37);--kode-card-ok-ink:#166534;--kode-card-warn:var(--dsw-alias-state-warn-primary,#d97706);--kode-card-warn-ink:#92400e;--kode-card-err:var(--dsw-alias-state-error-primary,#cf222e);--kode-card-err-ink:color-mix(in srgb,var(--kode-card-err) 68%,#7f1d1d);background-color:var(--kode-card-bg);box-shadow:none}
body[data-ds-dark-theme] .kode-bot-proposal{--kode-card-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-module-platform,#2c2c2e)));--kode-card-sub-bg:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#232324));--kode-card-chip-bg:var(--dsw-alias-bg-layer-3,color-mix(in srgb,var(--dsw-alias-label-primary,#f9fafb) 8%,var(--kode-card-bg)));--kode-card-border:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,rgba(255,255,255,.12)));--kode-card-fg:var(--dsw-alias-label-primary,#f9fafb);--kode-card-fg-2:var(--dsw-alias-label-secondary,#cfd3d6);--kode-card-bot:var(--dsw-alias-state-done-primary,#a78bfa);--kode-card-bot-ink:#c4b5fd;--kode-card-accent:var(--dsw-alias-state-business-primary,#5596ff);--kode-card-accent-ink:color-mix(in srgb,var(--kode-card-accent) 80%,#ffffff);--kode-card-ok:var(--dsw-alias-state-success-primary,#3fb950);--kode-card-ok-ink:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-card-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--kode-card-warn-ink:var(--dsw-alias-state-warn-secondary,#f7ad31);--kode-card-err:var(--dsw-alias-state-error-primary,#f85149);--kode-card-err-ink:color-mix(in srgb,var(--kode-card-err) 68%,#ffffff);box-shadow:none}
[data-kode-scene] .kode-bot-proposal{--kode-card-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(15,23,42,.14)));box-shadow:0 2px 10px rgba(15,23,42,.06)}
body[data-ds-dark-theme] [data-kode-scene] .kode-bot-proposal{--kode-card-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(255,255,255,.14)));box-shadow:0 4px 14px rgba(0,0,0,.28)}
.kode-bot-proposal{width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin:8px 0;border-radius:var(--dsw-radius-lg,12px);border:1px solid var(--kode-card-border);background-color:var(--kode-card-bg);color:var(--kode-card-fg);overflow:hidden;container-type:inline-size}
.kode-bot-proposal.is-done{border-color:color-mix(in srgb,var(--kode-card-ok) 36%,var(--kode-card-border))}
.kode-bot-proposal.is-warn{border-color:color-mix(in srgb,var(--kode-card-warn) 40%,var(--kode-card-border))}
.kode-bot-proposal.is-error{border-color:color-mix(in srgb,var(--kode-card-err) 42%,var(--kode-card-border))}
.kode-bp-topband{height:2px;width:100%;background:var(--kode-card-border)}
.kode-bp-topband.is-done{background:var(--kode-card-ok)}
.kode-bp-topband.is-error{background:var(--kode-card-err)}
.kode-bp-progress{width:100%;height:2px;background:var(--kode-card-chip-bg);overflow:hidden}
.kode-bp-progress-fill{height:100%;width:58%;border-radius:99px;background:var(--kode-card-accent);animation:kode-bp-indeterminate 1.6s ease-in-out infinite}
@keyframes kode-bp-indeterminate{0%{transform:translateX(-100%)}100%{transform:translateX(220%)}}
.kode-bp-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 15px 10px;background-color:var(--kode-card-bg);border-bottom:.5px solid var(--kode-card-border)}
.kode-bot-proposal.is-done .kode-bp-head{background-color:var(--kode-card-bg)}
.kode-bot-proposal.is-warn .kode-bp-head{background-color:var(--kode-card-bg)}
.kode-bot-proposal.is-error .kode-bp-head{background-color:var(--kode-card-bg)}
.kode-bp-id{display:flex;align-items:center;gap:12px;flex:1 1 240px;min-width:0;max-width:100%}
.kode-bp-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none}
.kode-bp-avatar-fallback{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:50%;corner-shape:round;flex:none;background:linear-gradient(135deg,#6366f1 0%,#8b5cf6 55%,#ec4899 100%);color:#fff;font-size:17px;font-weight:700;user-select:none}
.kode-bp-avatar-fallback.is-loading{opacity:.6}
.kode-bp-avatar-fallback.is-error{width:40px;height:40px;background:color-mix(in srgb,var(--kode-card-err) 14%,var(--kode-card-bg));color:var(--kode-card-err-ink);border:1px solid color-mix(in srgb,var(--kode-card-err) 40%,var(--kode-card-bg))}
.kode-bp-titles{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.kode-bp-name-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.kode-bp-name{margin:0;font-size:15px;font-weight:700;line-height:20px;color:var(--kode-card-fg);min-width:0;max-width:100%;overflow-wrap:anywhere}
.kode-bp-tagline{margin:0;font-size:12.5px;line-height:18px;color:var(--kode-card-fg-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bp-head-right{display:flex;align-items:center;gap:6px;flex:0 1 auto;margin-left:auto;flex-wrap:wrap;min-width:0;max-width:100%}
.kode-bp-body{padding:12px 16px 14px;display:flex;flex-direction:column;gap:11px;min-width:0;background-color:var(--kode-card-bg)}
.kode-bp-tags{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.kode-bp-badge{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:5px;font-size:11px;font-weight:600;line-height:18px;white-space:nowrap;border:.5px solid var(--kode-card-border);background:var(--kode-card-chip-bg);color:var(--kode-card-fg-2)}
.kode-bp-badge.is-bot{background:color-mix(in srgb,var(--kode-card-bot,#8b5cf6) 14%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-bot,#8b5cf6) 38%,var(--kode-card-bg,#ffffff));color:var(--kode-card-bot-ink,var(--kode-card-bot,#8b5cf6))}
.kode-bp-badge.is-accent{background:color-mix(in srgb,var(--kode-card-accent,#3b71e8) 14%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-accent,#3b71e8) 38%,var(--kode-card-bg,#ffffff));color:var(--kode-card-accent-ink,var(--kode-card-accent,#3b71e8))}
.kode-bp-badge.is-ok{background:color-mix(in srgb,var(--kode-card-ok,#1a7f37) 14%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-ok,#1a7f37) 36%,var(--kode-card-bg,#ffffff));color:var(--kode-card-ok-ink,var(--kode-card-ok,#1a7f37))}
.kode-bp-badge.is-warn{background:color-mix(in srgb,var(--kode-card-warn,#d97706) 14%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-warn,#d97706) 38%,var(--kode-card-bg,#ffffff));color:var(--kode-card-warn-ink,var(--kode-card-warn,#b45309))}
.kode-bp-badge.is-err{background:color-mix(in srgb,var(--kode-card-err,#cf222e) 14%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-err,#cf222e) 38%,var(--kode-card-bg,#ffffff));color:var(--kode-card-err-ink,var(--kode-card-err,#cf222e))}
.kode-bp-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:5px;font-size:11px;line-height:18px;background:var(--kode-card-chip-bg);border:.5px solid var(--kode-card-border);color:var(--kode-card-fg-2);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bp-tag.is-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px}
.kode-bp-tag.is-accent{background:color-mix(in srgb,var(--kode-card-accent,#3b71e8) 13%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-accent,#3b71e8) 36%,var(--kode-card-bg,#ffffff));color:var(--kode-card-accent-ink,var(--kode-card-accent,#3b71e8))}
.kode-bp-tag.is-bot{background:color-mix(in srgb,var(--kode-card-bot,#8b5cf6) 13%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-bot,#8b5cf6) 36%,var(--kode-card-bg,#ffffff));color:var(--kode-card-bot-ink,var(--kode-card-bot,#8b5cf6))}
.kode-bp-tag.is-warn{background:color-mix(in srgb,var(--kode-card-warn,#d97706) 13%,var(--kode-card-bg,#ffffff));border-color:color-mix(in srgb,var(--kode-card-warn,#d97706) 36%,var(--kode-card-bg,#ffffff));color:var(--kode-card-warn-ink,var(--kode-card-warn,#b45309))}
.kode-bp-dot{width:7px;height:7px;border-radius:50%;corner-shape:round;flex:none;display:inline-block}
.kode-bp-dot.is-blue{background:var(--kode-card-accent,var(--dsw-alias-state-business-primary,#5596ff))}
.kode-bp-dot.is-bot{background:var(--kode-card-bot,#8b5cf6)}
.kode-bp-dot.is-pulse{animation:kode-bot-pulse 1.4s ease-in-out infinite}
.kode-bp-persona-box{background:var(--kode-card-sub-bg);border:.5px solid transparent;border-radius:var(--dsw-radius-md,8px);padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.kode-bp-persona-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.kode-bp-sec-label{font-size:11px;font-weight:600;letter-spacing:.03em;color:var(--kode-card-fg-2)}
.kode-bp-persona-text{margin:0;font-size:12.5px;line-height:1.55;color:var(--kode-card-fg);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-bp-persona-text.is-clamped{display:-webkit-box;-webkit-line-clamp:3;line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.kode-bp-text-toggle{border:0;background:none;padding:0;color:var(--kode-card-accent-ink,var(--dsw-alias-link,var(--dsw-alias-state-business-primary,#3b71e8)));font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:3px;flex:none}
.kode-bp-text-toggle:hover{text-decoration:underline}
.kode-bp-text-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.kode-bp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;min-width:0}
.kode-bp-grid.is-single{grid-template-columns:minmax(0,1fr)}
@container (max-width: 520px){.kode-bp-grid{grid-template-columns:minmax(0,1fr)}}
.kode-bp-spec-cell{background:var(--kode-card-sub-bg);border:.5px solid transparent;border-radius:var(--dsw-radius-md,8px);padding:10px 12px;display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-bp-workspaces{display:flex;flex-direction:column;gap:4px;min-width:0}
.kode-bp-kv-row{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;color:var(--kode-card-fg-2)}
.kode-bp-kv-icon{flex:none;font-size:12px}
.kode-bp-kv-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--kode-card-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.kode-bot-proposal .kode-bot-skill-chip,.kode-bot-proposal .kode-connector-chip{background:var(--kode-card-chip-bg);border:.5px solid var(--kode-card-border);color:var(--kode-card-fg)}
.kode-bp-routine-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px}
.kode-bp-routine-item{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;font-size:12px;line-height:1.45;min-width:0}
.kode-bp-routine-item>.kode-bp-tag{flex:none}
.kode-bp-routine-item+.kode-bp-routine-item{padding-top:6px;border-top:.5px solid var(--kode-card-border)}
.kode-bp-routine-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.kode-bp-routine-name{font-weight:600;color:var(--kode-card-fg);min-width:0;max-width:100%;overflow-wrap:anywhere}
.kode-bp-routine-meta{font-size:11.5px;color:var(--kode-card-fg-2);overflow-wrap:anywhere}
.kode-bp-notice{display:flex;align-items:flex-start;gap:8px;padding:8px 11px;border-radius:var(--dsw-radius-md,8px);font-size:12px;line-height:1.5}
.kode-bp-notice>.kode-error{margin:0}
.kode-bp-notice.is-warn{background:color-mix(in srgb,var(--kode-card-warn) 12%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-warn) 38%,var(--kode-card-bg));color:var(--kode-card-fg)}
.kode-bp-notice.is-warn>.kode-error{color:var(--kode-card-fg)}
.kode-bp-notice.is-err{background:color-mix(in srgb,var(--kode-card-err) 11%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-err) 38%,var(--kode-card-bg));color:var(--kode-card-err-ink)}
.kode-bp-notice.is-err>.kode-error{color:var(--kode-card-err-ink)}
.kode-bp-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 16px;background:var(--kode-card-foot-bg);border-top:.5px solid var(--kode-card-border)}
.kode-bp-footer-note{font-size:12px;color:var(--kode-card-fg-2);display:inline-flex;align-items:center;gap:7px;min-width:0}
.kode-bp-footer-note.is-ok{color:var(--kode-card-ok-ink)}
.kode-bp-footer-actions{display:inline-flex;align-items:center;gap:8px;margin-left:auto;flex-wrap:wrap}
.kode-bp-skel{height:11px;border-radius:5px;background-color:var(--kode-card-sub-bg);background-image:linear-gradient(90deg,var(--kode-card-sub-bg) 25%,var(--kode-card-chip-bg) 50%,var(--kode-card-sub-bg) 75%);background-size:200% 100%;animation:kode-bp-shimmer 1.8s ease-in-out infinite}
.kode-bp-skel.is-block{height:34px;border-radius:8px}
.kode-bp-skel.is-cell{width:100%;height:48px;border-radius:8px}
@keyframes kode-bp-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
@container (max-width: 480px){.kode-bp-head{padding:11px 12px}.kode-bp-body{padding:10px 12px}.kode-bp-footer{padding:9px 12px}.kode-bp-head-right{margin-left:0}}
@media(prefers-reduced-motion:reduce){.kode-bp-progress-fill,.kode-bp-skel,.kode-bp-dot.is-pulse{animation:none !important}}
/* ── Inline Chat Cards: R1 DelegationRolesProposalCard (100% chat prose width, opaque DSH tokens) ── */
.kode-dr-card{--kode-card-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-base,#ffffff)));--kode-card-sub-bg:var(--dsw-alias-bg-module-platform,var(--dsw-alias-card-fill,#f5f6f7));--kode-card-foot-bg:color-mix(in srgb,var(--kode-card-sub-bg) 55%,var(--kode-card-bg));--kode-card-chip-bg:var(--dsw-alias-button-ghost-active-fill,color-mix(in srgb,var(--dsw-alias-label-primary,#0f1115) 6%,var(--kode-card-bg)));--kode-card-border:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,rgba(15,23,42,.10)));--kode-card-fg:var(--dsw-alias-label-primary,#0f1115);--kode-card-fg-2:var(--dsw-alias-label-secondary,#525866);--kode-card-bot:var(--dsw-alias-state-done-primary,#7c3aed);--kode-card-bot-ink:#5b21b6;--kode-card-accent:var(--dsw-alias-state-business-primary,#3b71e8);--kode-card-accent-ink:color-mix(in srgb,var(--kode-card-accent) 68%,#1e3a8a);--kode-card-ok:var(--dsw-alias-state-success-primary,#1a7f37);--kode-card-ok-ink:#166534;--kode-card-warn:var(--dsw-alias-state-warn-primary,#d97706);--kode-card-warn-ink:#92400e;--kode-card-err:var(--dsw-alias-state-error-primary,#cf222e);--kode-card-err-ink:color-mix(in srgb,var(--kode-card-err) 68%,#7f1d1d);width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin:8px 0;border-radius:var(--dsw-radius-lg,12px);border:1px solid var(--kode-card-border);background-color:var(--kode-card-bg);color:var(--kode-card-fg);box-shadow:none;overflow:hidden;container-type:inline-size;font-size:13px}
body[data-ds-dark-theme] .kode-dr-card{--kode-card-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-module-platform,#2c2c2e)));--kode-card-sub-bg:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#232324));--kode-card-chip-bg:var(--dsw-alias-bg-layer-3,color-mix(in srgb,var(--dsw-alias-label-primary,#f9fafb) 8%,var(--kode-card-bg)));--kode-card-border:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,rgba(255,255,255,.12)));--kode-card-fg:var(--dsw-alias-label-primary,#f9fafb);--kode-card-fg-2:var(--dsw-alias-label-secondary,#cfd3d6);--kode-card-bot:var(--dsw-alias-state-done-primary,#a78bfa);--kode-card-bot-ink:#c4b5fd;--kode-card-accent:var(--dsw-alias-state-business-primary,#5596ff);--kode-card-accent-ink:color-mix(in srgb,var(--kode-card-accent) 80%,#ffffff);--kode-card-ok:var(--dsw-alias-state-success-primary,#3fb950);--kode-card-ok-ink:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-card-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--kode-card-warn-ink:var(--dsw-alias-state-warn-secondary,#f7ad31);--kode-card-err:var(--dsw-alias-state-error-primary,#f85149);--kode-card-err-ink:color-mix(in srgb,var(--kode-card-err) 68%,#ffffff);box-shadow:none}
[data-kode-scene] .kode-dr-card{--kode-card-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(15,23,42,.14)));box-shadow:0 2px 10px rgba(15,23,42,.06)}
body[data-ds-dark-theme] [data-kode-scene] .kode-dr-card{--kode-card-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(255,255,255,.14)));box-shadow:0 4px 14px rgba(0,0,0,.28)}
.kode-dr-card.is-done{border-color:color-mix(in srgb,var(--kode-card-ok) 38%,var(--kode-card-border))}
.kode-dr-card.is-warn{border-color:color-mix(in srgb,var(--kode-card-warn) 40%,var(--kode-card-border))}
.kode-dr-card.is-error{border-color:color-mix(in srgb,var(--kode-card-err) 42%,var(--kode-card-border))}
.kode-dr-card.is-dismissed{opacity:.88}
.kode-dr-topband{height:2px;width:100%;background:var(--kode-card-border)}
.kode-dr-topband.is-bot-brand{background:var(--kode-card-border)}
.kode-dr-topband.is-done{background:var(--kode-card-ok)}
.kode-dr-topband.is-warn{background:var(--kode-card-warn)}
.kode-dr-topband.is-err{background:var(--kode-card-err)}
.kode-dr-topband.is-muted{background:var(--kode-card-border)}
.kode-dr-progress{width:100%;height:2px;background:var(--kode-card-chip-bg);overflow:hidden}
.kode-dr-progress-fill{height:100%;width:52%;border-radius:99px;background:var(--kode-card-accent);animation:kode-bp-indeterminate 1.6s ease-in-out infinite}
.kode-dr-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:11px 14px 10px;background-color:var(--kode-card-bg);border-bottom:.5px solid var(--kode-card-border)}
.kode-dr-head.is-plain{background-image:none;border-bottom:0}
.kode-dr-card.is-done .kode-dr-head{background-color:var(--kode-card-bg)}
.kode-dr-card.is-warn .kode-dr-head{background-color:var(--kode-card-bg)}
.kode-dr-card.is-error .kode-dr-head{background-color:var(--kode-card-bg)}
.kode-dr-head-id{display:flex;align-items:center;gap:11px;flex:1 1 220px;min-width:0;max-width:100%}
.kode-dr-icon{width:36px;height:36px;border-radius:10px;flex:none;display:inline-grid;place-items:center;font-size:16px;font-weight:700;color:#fff;background:linear-gradient(135deg,#3b71e8 0%,#6366f1 55%,#8b5cf6 100%);user-select:none}
.kode-dr-icon.is-bot{background:linear-gradient(135deg,#6366f1 0%,#8b5cf6 55%,#ec4899 100%)}
.kode-dr-icon.is-ok{background:linear-gradient(135deg,#16a34a 0%,#0d9488 100%)}
.kode-dr-icon.is-warn{background:color-mix(in srgb,var(--kode-card-warn) 18%,var(--kode-card-bg));color:var(--kode-card-warn-ink);border:1px solid color-mix(in srgb,var(--kode-card-warn) 44%,var(--kode-card-bg))}
.kode-dr-icon.is-err{background:color-mix(in srgb,var(--kode-card-err) 16%,var(--kode-card-bg));color:var(--kode-card-err-ink);border:1px solid color-mix(in srgb,var(--kode-card-err) 42%,var(--kode-card-bg))}
.kode-dr-icon.is-muted{background:var(--kode-card-chip-bg);color:var(--kode-card-fg-2)}
.kode-dr-icon.is-loading{opacity:.72}
.kode-dr-titles{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.kode-dr-name-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.kode-dr-name{margin:0;font-size:14.5px;font-weight:700;line-height:20px;color:var(--kode-card-fg);min-width:0;max-width:100%;overflow-wrap:anywhere}
.kode-dr-name.is-muted{color:var(--kode-card-fg-2)}
.kode-dr-sub{margin:0;font-size:12px;line-height:17px;color:var(--kode-card-fg-2);overflow-wrap:anywhere}
.kode-dr-head-right{display:flex;align-items:center;gap:5px;flex:0 1 auto;margin-left:auto;flex-wrap:wrap;min-width:0;max-width:100%}
.kode-dr-badge{display:inline-flex;align-items:center;gap:5px;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:600;line-height:18px;white-space:nowrap;border:0;background:var(--kode-card-sub-bg);color:var(--kode-card-fg-2)}
.kode-dr-badge.is-accent{background:var(--kode-card-sub-bg);color:var(--kode-card-accent-ink)}
.kode-dr-badge.is-bot{background:var(--kode-card-sub-bg);color:var(--kode-card-bot-ink)}
.kode-dr-badge.is-ok{background:var(--kode-card-sub-bg);color:var(--kode-card-ok-ink)}
.kode-dr-badge.is-warn{background:var(--kode-card-sub-bg);color:var(--kode-card-warn-ink)}
.kode-dr-badge.is-err{background:var(--kode-card-sub-bg);color:var(--kode-card-err-ink)}
.kode-dr-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 5px;border-radius:4px;font-size:11px;line-height:18px;background:var(--kode-card-sub-bg);border:0;color:var(--kode-card-fg-2);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-dr-tag.is-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px}
.kode-dr-tag.is-accent{background:var(--kode-card-sub-bg);color:var(--kode-card-accent-ink)}
.kode-dr-tag.is-bot{background:var(--kode-card-sub-bg);color:var(--kode-card-bot-ink)}
.kode-dr-tag.is-ok{background:var(--kode-card-sub-bg);color:var(--kode-card-ok-ink)}
.kode-dr-tag.is-err{background:var(--kode-card-sub-bg);color:var(--kode-card-err-ink)}
.kode-dr-op-pill{display:inline-flex;align-items:center;gap:3px;padding:0 3px;height:18px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:700;white-space:nowrap;flex:none;border:0;background:var(--kode-card-sub-bg)}
.kode-dr-op-pill.is-add{color:var(--kode-card-ok-ink)}
.kode-dr-op-pill.is-mod{color:var(--kode-card-accent-ink)}
.kode-dr-op-pill.is-del{color:var(--kode-card-err-ink)}
.kode-dr-dot{width:7px;height:7px;border-radius:50%;corner-shape:round;flex:none;display:inline-block}
.kode-dr-dot.is-blue{background:var(--kode-card-accent)}
.kode-dr-dot.is-pulse{animation:kode-bot-pulse 1.4s ease-in-out infinite}
.kode-dr-body{padding:12px 15px 14px;display:flex;flex-direction:column;gap:10px;min-width:0;background-color:var(--kode-card-bg)}
.kode-dr-footer{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:10px 15px;background-color:var(--kode-card-foot-bg);border-top:.5px solid var(--kode-card-border)}
.kode-dr-footer-note{font-size:12px;color:var(--kode-card-fg-2);display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 180px;overflow-wrap:anywhere}
.kode-dr-footer-note.is-ok{color:var(--kode-card-ok-ink);font-weight:500}
.kode-dr-footer-note.is-warn{color:var(--kode-card-warn-ink)}
.kode-dr-footer-note.is-err{color:var(--kode-card-err-ink)}
.kode-dr-footer-actions{display:inline-flex;align-items:center;gap:7px;margin-left:auto;flex-wrap:wrap;max-width:100%}
.kode-dr-notice{display:flex;align-items:flex-start;gap:8px;padding:8px 11px;border-radius:var(--dsw-radius-md,8px);font-size:12px;line-height:1.5;min-width:0}
.kode-dr-notice>.kode-error{margin:0}
.kode-dr-notice-copy{flex:1;min-width:0;overflow-wrap:anywhere}
.kode-dr-notice.is-warn{background:color-mix(in srgb,var(--kode-card-warn) 13%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-warn) 40%,var(--kode-card-bg));color:var(--kode-card-fg)}
.kode-dr-notice.is-err{background:color-mix(in srgb,var(--kode-card-err) 12%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-err) 40%,var(--kode-card-bg));color:var(--kode-card-err-ink)}
.kode-dr-notice.is-err>.kode-error{color:var(--kode-card-err-ink)}
.kode-dr-notice.is-ok{background:color-mix(in srgb,var(--kode-card-ok) 12%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-ok) 36%,var(--kode-card-bg));color:var(--kode-card-fg)}
.kode-dr-skel{height:11px;border-radius:5px;background-color:var(--kode-card-sub-bg);background-image:linear-gradient(90deg,var(--kode-card-sub-bg) 25%,var(--kode-card-chip-bg) 50%,var(--kode-card-sub-bg) 75%);background-size:200% 100%;animation:kode-bp-shimmer 1.7s ease-in-out infinite}
.kode-dr-skel.is-row{height:48px;border-radius:var(--dsw-radius-md,8px)}
.kode-dr-spec-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;min-width:0}
@container (max-width: 500px){.kode-dr-spec-grid{grid-template-columns:minmax(0,1fr)}}
.kode-dr-spec-cell{background-color:var(--kode-card-sub-bg);border:.5px solid transparent;border-radius:var(--dsw-radius-md,8px);padding:9px 11px;display:flex;flex-direction:column;gap:6px;min-width:0}
.kode-dr-sec-label{font-size:11px;font-weight:600;color:var(--kode-card-fg-2);letter-spacing:.02em;display:inline-flex;align-items:center;gap:5px}
.kode-dr-target-row{display:flex;align-items:center;gap:8px;min-width:0}
.kode-dr-mini-av-wrap{display:inline-flex;align-items:center;justify-content:center;flex:none}
.kode-dr-mini-av{width:24px;height:24px;border-radius:50%;corner-shape:round;flex:none;display:inline-grid;place-items:center;color:#fff;font-size:10.5px;font-weight:700;user-select:none}
.kode-dr-mini-av.is-agent{background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%)}
.kode-dr-mini-av.is-bot{background:linear-gradient(135deg,#6366f1 0%,#8b5cf6 55%,#ec4899 100%)}
.kode-dr-target-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.kode-dr-target-copy strong{font-size:12.5px;color:var(--kode-card-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-dr-target-copy span{font-size:11.5px;color:var(--kode-card-fg-2);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-dr-tag-wrap{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
.kode-dr-desc-box{background-color:var(--kode-card-sub-bg);border:.5px solid transparent;border-radius:var(--dsw-radius-md,8px);padding:9px 11px;display:flex;flex-direction:column;gap:5px;min-width:0}
.kode-dr-desc-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.kode-dr-desc-text{margin:0;font-size:12px;line-height:1.55;color:var(--kode-card-fg);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-dr-desc-text.is-muted{color:var(--kode-card-fg-2)}
.kode-dr-desc-text.is-clamped{display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.kode-dr-text-toggle{border:0;background:none;padding:0;color:var(--kode-card-accent-ink);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:3px;flex:none;align-self:flex-start}
.kode-dr-text-toggle:hover{text-decoration:underline}
.kode-dr-text-toggle:focus-visible,.kode-dr-check:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b71e8));outline-offset:2px}
.kode-dr-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:2px}
.kode-dr-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.kode-dr-item{display:flex;align-items:flex-start;gap:9px;padding:9px 11px;border-radius:var(--dsw-radius-md,8px);background-color:var(--kode-card-sub-bg);border:.5px solid transparent;border-left:3px solid var(--kode-card-border);min-width:0;transition:opacity 140ms ease,border-color 140ms ease}
.kode-dr-item.is-add{border-left-color:var(--kode-card-ok)}
.kode-dr-item.is-mod{border-left-color:var(--kode-card-accent)}
.kode-dr-item.is-del{border-left-color:var(--kode-card-err)}
.kode-dr-item.is-unchecked{opacity:.54}
.kode-dr-item.is-item-err{border-color:color-mix(in srgb,var(--kode-card-err) 44%,var(--kode-card-border));border-left-width:3px;border-left-color:var(--kode-card-err);background-color:color-mix(in srgb,var(--kode-card-err) 6%,var(--kode-card-sub-bg))}
.kode-dr-check{width:15px;height:15px;margin:2px 0 0;flex:none;accent-color:var(--kode-card-accent);cursor:pointer}
.kode-dr-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.kode-dr-item-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;min-width:0}
.kode-dr-item-title-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;max-width:100%}
.kode-dr-item-name{font-size:13px;font-weight:600;color:var(--kode-card-fg);min-width:0;max-width:100%;overflow-wrap:anywhere}
.kode-dr-item.is-del .kode-dr-item-name{text-decoration:line-through;color:var(--kode-card-fg-2)}
.kode-dr-item-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;max-width:100%}
.kode-dr-item-err-msg{font-size:11.5px;color:var(--kode-card-err-ink);padding:5px 8px;border-radius:5px;background-color:color-mix(in srgb,var(--kode-card-err) 11%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-err) 34%,var(--kode-card-bg));overflow-wrap:anywhere}
.kode-dr-diff-list{display:flex;flex-direction:column;gap:5px;min-width:0}
.kode-dr-diff-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;line-height:1.45;min-width:0}
.kode-dr-diff-key{font-size:11px;font-weight:600;color:var(--kode-card-fg-2);min-width:44px;flex:none}
.kode-dr-diff-old{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:1px 6px;border-radius:4px;background-color:color-mix(in srgb,var(--kode-card-err) 11%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-err) 30%,var(--kode-card-bg));color:var(--kode-card-err-ink);text-decoration:line-through;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-dr-diff-arrow{color:var(--kode-card-fg-2);font-size:11px;flex:none}
.kode-dr-diff-new{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:1px 6px;border-radius:4px;background-color:color-mix(in srgb,var(--kode-card-ok) 13%,var(--kode-card-bg));border:.5px solid color-mix(in srgb,var(--kode-card-ok) 34%,var(--kode-card-bg));color:var(--kode-card-ok-ink);font-weight:600;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-dr-diff-desc-wrap{display:flex;flex-direction:column;gap:4px;min-width:0}
.kode-dr-diff-desc-panel{margin-top:2px;padding:7px 9px;border-radius:6px;background-color:var(--kode-card-bg);border:.5px solid var(--kode-card-border);display:flex;flex-direction:column;gap:5px;font-size:11.5px;line-height:1.5;min-width:0}
.kode-dr-diff-desc-old{padding:4px 7px;border-radius:4px;background-color:color-mix(in srgb,var(--kode-card-err) 9%,var(--kode-card-bg));border-left:2px solid var(--kode-card-err);color:var(--kode-card-fg-2);text-decoration:line-through;overflow-wrap:anywhere}
.kode-dr-diff-desc-new{padding:4px 7px;border-radius:4px;background-color:color-mix(in srgb,var(--kode-card-ok) 10%,var(--kode-card-bg));border-left:2px solid var(--kode-card-ok);color:var(--kode-card-fg);overflow-wrap:anywhere}
@container (max-width: 460px){.kode-dr-head{padding:11px 12px 10px}.kode-dr-body{padding:10px 12px 12px}.kode-dr-footer{padding:9px 12px}.kode-dr-head-right{margin-left:0}.kode-dr-footer-actions{margin-left:0;width:100%;justify-content:flex-end}}
@media(prefers-reduced-motion:reduce){.kode-dr-progress-fill,.kode-dr-skel,.kode-dr-dot.is-pulse{animation:none !important}}
.kode-bot-inbox{padding:14px 16px;border-radius:12px;background:color-mix(in srgb,#f0b232 10%,var(--dsw-alias-bg-module-platform));box-shadow:0 0 0 .5px color-mix(in srgb,#f0b232 40%,transparent)}.kode-inbox-list{display:flex;flex-direction:column;gap:10px;margin:0;padding:0;list-style:none}.kode-inbox-item{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform))}.kode-inbox-who{display:flex;align-items:center;gap:6px;font-size:12px}.kode-inbox-text{margin:0;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:6;line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}.kode-inbox-steps{margin:0;padding-left:20px;font-size:13px}.kode-inbox-note,.kode-inbox-draft{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:none;color:inherit;font:inherit}.kode-inbox-draft{resize:vertical}
.kode-bot-settings{height:auto;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;max-width:940px;width:100%;margin:0 auto;padding:0 0 32px;container-type:inline-size}.kode-bot-pane-columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:16px;align-items:start}.kode-bot-pane-columns.kode-bots-grid,.kode-bot-pane-columns.kode-bot-templates-grid{align-items:stretch}.kode-bot-pane-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);min-width:0}.kode-bot-pane-card>h4{margin:0;font-size:12px;font-weight:700;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}.kode-bot-pane-card .kode-field{margin:0}.kode-bot-run-form{display:flex;flex-direction:column;gap:16px;width:100%}.kode-bot-media-field{gap:10px}.kode-bot-asset-previews{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:8px;align-items:stretch}.kode-bot-nameplate-preview-wrap{max-width:none;align-self:center}.kode-bot-scene-preview{height:100%;min-height:96px}.kode-bot-banner-picker{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:6px}.kode-bot-banner-picker .kode-banner-chip{justify-content:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-bot-banner-color{justify-content:center}.kode-bot-avatar-grid{grid-template-columns:repeat(auto-fill,minmax(76px,1fr));max-height:min(240px,30vh);gap:6px;padding:2px}.kode-bot-avatar-grid .kode-avatar-choice{padding:6px 4px;gap:4px}.kode-bot-subhead{margin-top:2px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}.kode-bot-asset-actions{gap:6px}.kode-bot-settings-pane .kode-bot-actions{margin-top:4px}
.kode-task-board{display:flex;flex-direction:column;gap:12px}.kode-task-columns{display:flex;flex-direction:column;gap:14px}.kode-task-column h4{margin:0 0 6px;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}.kode-task-card{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);border-left:3px solid var(--dsw-alias-border-l2)}.kode-task-card[data-status=needs_user]{border-left-color:#f0b232}.kode-task-card[data-status=in_progress]{border-left-color:var(--dsw-alias-state-business-primary,#5865f2)}.kode-task-card[data-status=waiting]{border-left-color:#949ba4}.kode-task-card[data-status=done]{border-left-color:#23a55a;opacity:.75}.kode-task-head{display:flex;align-items:flex-start;gap:8px}.kode-task-head>.kode-agent-name{flex:1}.kode-task-remove{border:0;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:16px;line-height:16px}.kode-task-reason{font-size:12px}.kode-task-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.kode-task-meta .kode-field{margin:0;min-width:110px}.kode-agent-tag.is-late{color:#f23f43;border-color:#f23f43}
.kode-bot-routine-picks{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.kode-bot-routine-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px;font-size:13px}.kode-bot-template-routines{display:block;font-size:12px;line-height:18px;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kode-bot-quiet{display:flex;flex-direction:column;gap:8px}
.kode-bot-quick-create{display:flex;flex-direction:column;gap:14px;padding:0 20px 20px;border-radius:var(--dsw-radius-xl);border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);overflow:hidden;box-sizing:border-box;width:100%}.kode-bot-quick-create-band{margin:0 -20px 2px;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;background:var(--kode-bot-scene,linear-gradient(125deg,#5865f2,#7c3aed))}.kode-bot-quick-create-badge{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:12px;background:rgba(255,255,255,.22);color:#fff;font-size:18px;font-weight:700}.kode-bot-quick-create-band .kode-task-remove{color:#fff;opacity:.9}.kode-bot-quick-create-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.kode-bot-quick-create-head h4{margin:0 0 2px;font-size:15px}.kode-bot-quick-create-head p{margin:0;font-size:12px}
.kode-tone-picker{display:flex;flex-direction:column;gap:8px}.kode-tone-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.kode-tone-picker.is-compact .kode-tone-grid{grid-template-columns:repeat(auto-fill,minmax(108px,1fr))}.kode-tone-card{display:flex;flex-direction:column;gap:3px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:9px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease}.kode-tone-card strong{font-size:12px;line-height:1.3}.kode-tone-card .kode-secondary{font-size:11px;line-height:1.4}.kode-tone-card:hover{border-color:var(--dsw-alias-state-business-primary,#5865f2)}.kode-tone-card.is-active{border-color:var(--dsw-alias-state-business-primary,#5865f2);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 10%,var(--dsw-alias-bg-base))}.kode-tone-example{margin:0;padding:7px 10px;border-radius:8px;background:var(--dsw-alias-bg-base);border:.5px solid var(--dsw-alias-border-l3);font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}.kode-tone-example-tag{display:inline-block;margin-right:6px;padding:0 6px;border-radius:999px;font-size:10px;font-weight:700;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 15%,transparent);color:var(--dsw-alias-state-business-primary,#5865f2)}@media (max-width:640px){.kode-tone-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.kode-kanban,.kode-bots-section.kode-kanban{display:flex;flex-direction:column;gap:12px;margin-bottom:0}.kode-kanban-header{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}.kode-kanban-header p{margin:2px 0 0;font-size:12px}.kode-kanban-search{display:flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);min-width:200px}.kode-kanban-search input{flex:1;min-width:0;border:0;background:none;color:inherit;font:inherit;font-size:12px;outline:none}
.kode-kanban-filters{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.kode-kanban-filter-count{font-size:10px;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 20%,transparent);color:var(--dsw-alias-label-primary)}
.kode-kanban-add{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kode-kanban-add>.kode-field{margin:0;min-width:140px}.kode-kanban-add-input{flex:1 1 240px}
.kode-partner-board{display:flex;flex-direction:column;gap:14px;min-width:0}
.kode-partner-board-strip{display:flex;align-items:stretch;gap:8px;overflow-x:auto;scrollbar-width:none;padding:4px}
.kode-partner-board-avatar-item{position:relative;display:flex;flex:none}
.kode-partner-board-filter,.kode-partner-board-chat-btn,.kode-partner-board-card-filter{border:0;background:none;color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;border-radius:var(--dsw-radius-md,8px)}
.kode-partner-board-filter{display:flex;flex:none;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:104px;padding:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-partner-board-filter[aria-pressed=true]{border-color:var(--dsw-alias-accent-primary,var(--dsw-alias-state-business-primary));background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-base))}
.kode-partner-board button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.kode-partner-board-face{position:relative;display:inline-flex}
.kode-partner-board-face .kode-partner-board-badge{position:absolute;inset-block-start:-4px;inset-inline-end:-7px;z-index:1}
.kode-partner-board-badge{border-radius:999px;padding:0 4px;font-size:10px;line-height:16px;font-weight:600;color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--board-badge-tone) 28%,var(--dsw-alias-bg-base))}
.kode-partner-board-badge.is-amber{--board-badge-tone:var(--dsw-alias-state-warning-primary,#c98a12)}
.kode-partner-board-badge.is-brand{--board-badge-tone:var(--dsw-alias-accent-primary,var(--dsw-alias-state-business-primary))}
.kode-partner-board-badge.is-blue{--board-badge-tone:var(--dsw-alias-state-info-primary,#4585ed);animation:kode-bot-pulse 1.4s ease-in-out infinite}
.kode-partner-board-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:86px;font-size:12px}
.kode-partner-board-counts{color:var(--dsw-alias-label-secondary);font-size:10px;white-space:nowrap}
.kode-partner-board-chat-btn{position:absolute;inset-block-start:2px;inset-inline-end:2px;opacity:0;background:var(--dsw-alias-bg-base);min-width:22px;min-height:22px}
.kode-partner-board-avatar-item:hover .kode-partner-board-chat-btn,.kode-partner-board-avatar-item:focus-within .kode-partner-board-chat-btn{opacity:1}
@media (hover:none){.kode-partner-board-chat-btn{opacity:1}}
.kode-partner-board-col-avatars{display:inline-flex;align-items:center;flex:none;margin-inline-start:auto}
.kode-partner-board-filter .kode-partner-board-col-avatars{margin-inline-start:0}
.kode-partner-board-col-avatars>span{display:inline-flex;align-items:center;justify-content:center;border-radius:999px;background:var(--dsw-alias-bg-base);box-shadow:0 0 0 1px var(--dsw-alias-bg-base)}
.kode-partner-board-col-avatars>span+span{margin-inline-start:-4px}
.kode-partner-board-overflow{padding:0 4px;font-size:10px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-partner-board-card-filter{display:inline-flex;padding:0}
.kode-partner-board-tools{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-partner-board-tools .kode-kanban-add{flex:1}
.kode-partner-board .kode-kanban-grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
@media (max-width:900px){.kode-partner-board .kode-kanban-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:620px){.kode-partner-board .kode-kanban-grid{grid-template-columns:minmax(0,1fr)}}
@media (prefers-reduced-motion:reduce){.kode-partner-board-badge.is-blue,.kode-partner-board .kode-kanban-live-dot{animation:none}}
.kode-kanban-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;align-items:start}
.kode-kanban-col{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:12px;background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l3);min-height:160px;min-width:0}
.kode-kanban-col.is-amber{background:color-mix(in srgb,#f0b232 7%,var(--dsw-alias-bg-module-platform));border-color:color-mix(in srgb,#f0b232 32%,transparent)}
.kode-kanban-col.is-blue{background:color-mix(in srgb,#3d6ff5 6%,var(--dsw-alias-bg-module-platform));border-color:color-mix(in srgb,#3d6ff5 24%,transparent)}
.kode-kanban-col.is-green{background:color-mix(in srgb,#23a55a 6%,var(--dsw-alias-bg-module-platform));border-color:color-mix(in srgb,#23a55a 24%,transparent)}
.kode-kanban-col-head{display:flex;align-items:center;gap:6px;padding:2px 2px 4px}.kode-kanban-col-head h4{margin:0;font-size:12px;font-weight:700;letter-spacing:.02em;flex:1;min-width:0}
.kode-kanban-col-dot{width:8px;height:8px;border-radius:50%;corner-shape:round;flex:none;background:#949ba4}.kode-kanban-col.is-amber .kode-kanban-col-dot{background:#f0b232}.kode-kanban-col.is-blue .kode-kanban-col-dot{background:#3d6ff5}.kode-kanban-col.is-green .kode-kanban-col-dot{background:#23a55a}
.kode-kanban-col-count{font-size:11px;font-weight:600;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.kode-kanban-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.kode-kanban-empty{margin:auto 0;padding:18px 8px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.kode-kanban-card{display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:9px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-base));box-shadow:0 1px 2px rgba(0,0,0,.08),0 0 0 .5px var(--dsw-alias-border-l3);min-width:0}
.kode-kanban-card.is-live{box-shadow:0 0 0 1px color-mix(in srgb,#3d6ff5 45%,transparent)}
.kode-kanban-card-head{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary)}.kode-kanban-who{display:inline-flex;align-items:center;gap:5px;min-width:0;font-weight:500;color:var(--dsw-alias-label-primary)}.kode-kanban-who>span:not(.kode-agent-avatar){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-kanban-time{margin-left:auto;font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-kanban-pill{display:inline-flex;align-items:center;gap:5px;align-self:flex-start;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-kanban-pill.is-amber{background:color-mix(in srgb,#f0b232 20%,transparent);color:#c98a12}.kode-kanban-pill.is-blue{background:color-mix(in srgb,#3d6ff5 18%,transparent);color:#3d6ff5}.kode-kanban-pill.is-violet{background:color-mix(in srgb,#7c3aed 16%,transparent);color:#6d28d9}body[data-ds-dark-theme] .kode-kanban-pill.is-violet{background:color-mix(in srgb,#a78bfa 18%,transparent);color:#c4b5fd}.kode-kanban-pill.is-green{background:color-mix(in srgb,#23a55a 18%,transparent);color:#23a55a}.kode-kanban-pill.is-rose{background:color-mix(in srgb,#f23f43 18%,transparent);color:#f23f43}
.kode-kanban-live-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:currentColor;animation:kode-bot-pulse 1.4s ease-in-out infinite}
.kode-kanban-title{font-size:13px;line-height:1.4;overflow-wrap:anywhere}.kode-kanban-desc{margin:0;font-size:12px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}.kode-kanban-desc.is-explicit{-webkit-line-clamp:8;line-clamp:8}.kode-kanban-support{margin:0;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.kode-kanban-background{border-top:.5px solid var(--dsw-alias-border-l3);padding-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}.kode-kanban-background summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}.kode-kanban-background-body{margin-top:6px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}.kode-kanban-steps{margin:0;padding-left:18px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-kanban-card-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding-top:2px}.kode-kanban-card-foot .kode-field{margin:0;min-width:96px;flex:1 1 96px}.kode-kanban-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-connectors-panel{display:flex;flex-direction:column;gap:14px}.kode-connector-env-bar{display:flex;flex-wrap:wrap;gap:8px}.kode-connector-env-pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 10px 3px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}.kode-connector-env-pill.is-ok{border-color:color-mix(in srgb,#23a55a 45%,transparent);color:#23a55a}
.kode-connectors-active h4,.kode-connectors-catalog h4{margin:0 0 8px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.kode-connector-list{display:flex;flex-direction:column;gap:10px;margin:0;padding:0;list-style:none}
.kode-connector-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l3)}.kode-connector-card.is-paused{opacity:.72}
.kode-connector-card-head{display:flex;align-items:center;gap:10px}.kode-connector-card-title{flex:1;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kode-connector-status{font-size:11px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary)}.kode-connector-status.is-on{color:#23a55a;background:color-mix(in srgb,#23a55a 14%,transparent)}
.kode-connector-icon{display:inline-grid;place-items:center;border-radius:8px;flex-shrink:0;box-shadow:inset 0 0 0 .5px rgba(255,255,255,.16),0 1px 2px rgba(0,0,0,.16)}.kode-connector-icon>svg{display:block}.kode-connector-icon.is-compact{border-radius:5px;box-shadow:inset 0 0 0 .5px rgba(255,255,255,.18)}.kode-connector-icon.is-light{box-shadow:inset 0 0 0 1px rgba(15,23,42,.12),0 1px 2px rgba(0,0,0,.08)}
.kode-connector-badge{display:inline-flex;align-items:center;justify-content:center;min-width:36px;height:24px;padding:0 7px;border-radius:7px;font-size:11px;font-weight:700;color:#fff;flex-shrink:0;background:#64748b}
.kode-connector-badge.is-green{background:#16a34a}.kode-connector-badge.is-purple{background:#7c3aed}.kode-connector-badge.is-blue{background:#2563eb}.kode-connector-badge.is-amber{background:#d97706}.kode-connector-badge.is-indigo{background:#4f46e5}.kode-connector-badge.is-rose{background:#e11d48}.kode-connector-badge.is-slate{background:#475569}
.kode-connector-how{display:flex;align-items:baseline;gap:8px;padding:6px 10px;border-radius:7px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:1.5;overflow-wrap:anywhere}.kode-connector-how-label{font-size:11px;font-weight:700;color:var(--dsw-alias-label-secondary);flex-shrink:0;min-width:4em;text-align:left}
.kode-connector-webhook-box{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:8px;border:.5px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}.kode-connector-webhook-row,.kode-connector-secret-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.kode-connector-url{flex:1;min-width:0;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-connector-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px}.kode-connector-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-connector-catalog-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px}.kode-connector-catalog-head h4{margin:0}.kode-connector-group-label{margin:12px 0 6px;font-size:11px;font-weight:700;letter-spacing:.03em;color:var(--dsw-alias-label-secondary)}
.kode-connector-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.kode-connector-tile{display:flex;flex-direction:column;gap:6px;padding:12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:border-color 140ms ease,transform 140ms ease}.kode-connector-tile:hover{border-color:var(--dsw-alias-state-business-primary,#5865f2);transform:translateY(-1px)}.kode-connector-tile.is-added{border-color:color-mix(in srgb,#23a55a 45%,var(--dsw-alias-border-l3))}
.kode-connector-tile-head{display:flex;align-items:center;gap:9px}.kode-connector-tile-count{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}.kode-connector-tile-count.is-added{color:#23a55a;font-weight:600}.kode-connector-tile-desc{font-size:12px;line-height:1.45}
.kode-connector-editor{display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}.kode-connector-editor-head{display:flex;align-items:center;gap:9px}.kode-connector-check{display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer}.kode-connector-services{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.kode-connector-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 9px 2px 3px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l3);font-size:12px;line-height:18px}.kode-connector-chip.is-paused{opacity:.55}
.kode-connector-quick-picks{display:flex;flex-wrap:wrap;gap:6px}.kode-connector-pick-chip{display:inline-flex;align-items:center;gap:6px;padding-left:6px}
.kode-watch-name-row{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-session-bot-board,.kode-session-bot-connectors{display:flex;flex-direction:column;gap:8px}
.kode-session-bot-counts{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 6px}
.kode-session-bot-list{display:flex;flex-direction:column;gap:0;min-width:0}
/* The filter pills must stay as small as the board pills: the host button
   defaults (inherited font, min-height, padding) used to inflate them. */
.kode-kanban-pill.is-filter-btn{height:auto;min-height:0;margin:0;padding:1px 7px;border:0;font-family:inherit;font-size:11px;font-weight:600;line-height:16px;cursor:pointer;transition:box-shadow 120ms ease,opacity 120ms ease}
.kode-kanban-pill.is-filter-btn[aria-pressed=true]{box-shadow:0 0 0 1.5px currentColor}
.kode-kanban-pill.is-filter-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-kanban-pill.is-filter-btn:disabled{cursor:default;opacity:.6}
/* Plan C: header-right lightweight filter dropdown + non-zero micro-dots with hover right-side yield. */
.kode-board-head-controls{display:inline-flex;align-items:center;justify-content:flex-end;gap:0;min-width:0;max-width:100%;height:24px}
.kode-board-dots{display:inline-flex;align-items:center;gap:6px;margin-right:6px;flex:0 1 auto;min-width:0;max-width:128px;overflow:hidden;opacity:1;transition:max-width 140ms cubic-bezier(.22,1,.36,1),opacity 120ms ease,margin-right 140ms ease}
.kode-board-dot-chip{display:inline-flex;align-items:center;gap:3px;flex:none;font-size:11px;font-weight:500;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kode-board-dot-mark{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--kb-dot,#64748b);flex:none}
.kode-board-filter-trigger{display:inline-flex;align-items:center;gap:4px;flex:none;height:22px;min-height:0;margin:0;padding:0 7px;border:1px solid var(--kb-bd,rgba(15,23,42,.11));border-radius:7px;background:var(--kb-bg,rgba(15,23,42,.055));color:var(--kb-ink,#475569);font-family:inherit;font-size:11px;font-weight:600;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.kode-board-filter-trigger:hover{border-color:color-mix(in srgb,var(--kb-dot,#64748b) 48%,transparent)}
.kode-board-filter-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-board-trigger-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--kb-dot,#64748b);flex:none}
.kode-board-trigger-text{white-space:nowrap}
.kode-board-trigger-caret{font-size:9px;line-height:1;opacity:.75;margin-left:1px}
.kode-board-filter-menu{min-width:148px}
.kode-board-menu-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--kb-dot,#64748b);flex:none}
.kode-board-menu-row{display:flex;align-items:center;justify-content:space-between;gap:16px;width:100%;min-width:0}
.kode-board-menu-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-board-menu-count{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);flex:none}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-slate{--kb-dot:#64748b;--kb-ink:#475569;--kb-bg:rgba(15,23,42,.055);--kb-bd:rgba(15,23,42,.11)}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-amber{--kb-dot:#d97706;--kb-ink:#92400e;--kb-bg:rgba(217,119,6,.11);--kb-bd:rgba(217,119,6,.28)}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-blue{--kb-dot:#2563eb;--kb-ink:#1d4ed8;--kb-bg:rgba(37,99,235,.10);--kb-bd:rgba(37,99,235,.26)}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-violet{--kb-dot:#7c3aed;--kb-ink:#6d28d9;--kb-bg:rgba(124,58,237,.11);--kb-bd:rgba(124,58,237,.28)}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-green{--kb-dot:#16a34a;--kb-ink:#116b32;--kb-bg:rgba(22,163,74,.10);--kb-bd:rgba(22,163,74,.26)}
:is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-rose{--kb-dot:#e11d48;--kb-ink:#be123c;--kb-bg:rgba(225,29,72,.10);--kb-bd:rgba(225,29,72,.26)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-slate{--kb-dot:#94a3b8;--kb-ink:#cbd5e1;--kb-bg:rgba(255,255,255,.07);--kb-bd:rgba(255,255,255,.14)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-amber{--kb-dot:#f59e0b;--kb-ink:#fbbf24;--kb-bg:rgba(245,158,11,.15);--kb-bd:rgba(245,158,11,.32)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-blue{--kb-dot:#60a5fa;--kb-ink:#7cb3ff;--kb-bg:rgba(59,130,246,.16);--kb-bd:rgba(96,165,250,.34)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-violet{--kb-dot:#a78bfa;--kb-ink:#c4b5fd;--kb-bg:rgba(167,139,250,.17);--kb-bd:rgba(167,139,250,.36)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-green{--kb-dot:#34d399;--kb-ink:#6ee7b7;--kb-bg:rgba(52,211,153,.15);--kb-bd:rgba(52,211,153,.32)}
body[data-ds-dark-theme] :is(.kode-board-filter-trigger,.kode-board-dot-chip,.kode-board-menu-dot).is-rose{--kb-dot:#fb7185;--kb-ink:#fda4af;--kb-bg:rgba(251,113,133,.16);--kb-bd:rgba(251,113,133,.34)}
/* Lightweight section action: the same 22px hit area as the native row remove button.
   Native SessionPanel draws [data-session-panel-grip] at position:absolute;right:2px and hides
   section.actions on .head:hover for read-only counts. For headers with .kode-section-icon-button
   or Plan C .kode-board-head-controls, keep controls visible in flex flow and reveal hover-only
   action/grip cleanly with zero overlap. */
.kode-section-icon-button{display:inline-grid;place-items:center;flex:none;width:22px;height:22px;margin-left:auto;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background 120ms ease,color 120ms ease}
.kode-section-icon-button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-section-icon-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
/* Icon-only headers (e.g. kode-bot-connectors): side-by-side hover reveal. */
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls)){gap:2px}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>h2{margin-right:6px}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>:has(.kode-section-icon-button){flex:0 0 auto;margin-left:auto;overflow:visible}
[data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>:has(.kode-section-icon-button){visibility:visible}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>[data-session-panel-grip]{position:static;top:auto;right:auto;flex:none;margin:0 -4px 0 0;transition:opacity 120ms ease}
[data-session-panel] [data-session-panel-section][data-dragging]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>[data-session-panel-grip]{opacity:1}
/* Plan C headers (kode-bot-board & kode-tapd-links): filter dropdown stays visible at rest flush right,
   and yields smoothly left on hover/focus-within/menu-open while auxiliary micro-dots fold away. */
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls){gap:0;align-items:center}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls)>h2{flex:0 0 auto;margin-right:8px}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls)>:has(.kode-board-head-controls){flex:1 1 auto;margin-left:auto;min-width:0;overflow:visible}
[data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-board-head-controls)>:has(.kode-board-head-controls){visibility:visible;opacity:1;pointer-events:auto}
[data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls)>[data-session-panel-grip]{position:static;top:auto;right:auto;flex:none;margin:0;transition:width 140ms cubic-bezier(.22,1,.36,1),margin 140ms cubic-bezier(.22,1,.36,1),opacity 120ms ease}
[data-session-panel] [data-session-panel-section][data-dragging]>:first-child:has(.kode-board-head-controls)>[data-session-panel-grip]{width:20px;margin:0 -4px 0 2px;opacity:1}
@media(hover:hover){
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>:has(.kode-section-icon-button){opacity:0;pointer-events:none;transition:opacity 120ms ease}
  [data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls)):is(:hover,:focus-within,:has([aria-expanded=true],[data-state=open]))>:has(.kode-section-icon-button){opacity:1;pointer-events:auto}
  [data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls)):is(:hover,:focus-within,:has([aria-expanded=true],[data-state=open]))>[data-session-panel-grip]{opacity:var(--section-grip-opacity,1)}
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls) .kode-board-head-controls>.kode-section-icon-button{width:0;min-width:0;margin:0;padding:0;opacity:0;overflow:hidden;pointer-events:none;transition:width 140ms cubic-bezier(.22,1,.36,1),margin 140ms cubic-bezier(.22,1,.36,1),opacity 120ms ease,background 120ms ease,color 120ms ease}
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls)>[data-session-panel-grip]{width:0;overflow:hidden;opacity:0;pointer-events:none}
  [data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-board-head-controls):is(:hover,:focus-within,:has([aria-expanded=true],[data-state=open])) .kode-board-head-controls>.kode-section-icon-button{width:22px;margin-left:4px;opacity:1;pointer-events:auto}
  [data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-board-head-controls):is(:hover,:focus-within,:has([aria-expanded=true],[data-state=open]))>[data-session-panel-grip]{width:calc(20px * var(--section-grip-opacity,1));margin:0 calc(-4px * var(--section-grip-opacity,1)) 0 calc(2px * var(--section-grip-opacity,1));opacity:var(--section-grip-opacity,1)}
  [data-session-panel] [data-session-panel-section]:not([data-dragging])>:first-child:has(.kode-board-head-controls):is(:hover,:focus-within,:has([aria-expanded=true],[data-state=open])) .kode-board-dots{max-width:0;margin-right:0;opacity:0;pointer-events:none}
}
@media(hover:none){
  [data-session-panel] [data-session-panel-section]>:first-child:has(:is(.kode-section-icon-button,.kode-board-head-controls))>[data-session-panel-grip]{display:none}
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls) .kode-board-head-controls>.kode-section-icon-button{width:22px;margin-left:4px;opacity:1;pointer-events:auto}
}
@media(prefers-reduced-motion:reduce){
  [data-session-panel] [data-session-panel-section]>:first-child:has(:is(.kode-section-icon-button,.kode-board-head-controls))>:is(:has(.kode-section-icon-button),[data-session-panel-grip]),
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-section-icon-button):not(:has(.kode-board-head-controls))>:is(:has(.kode-section-icon-button),[data-session-panel-grip]),
  [data-session-panel] [data-session-panel-section]>:first-child:has(.kode-board-head-controls) .kode-board-head-controls>.kode-section-icon-button,
  .kode-section-icon-button,.kode-board-dots,.kode-board-filter-trigger{transition:none}
}
.kode-session-bot-item-act{display:inline-flex;align-items:center;white-space:nowrap;border:0;background:color-mix(in srgb,#3d6ff5 16%,transparent);color:#3d6ff5;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:600;line-height:16px;cursor:pointer;flex:none}
.kode-session-bot-item-act:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-session-bot-empty{margin:0;padding:0 6px;font-size:12px}

.kode-git-tab-icon{margin-right:5px;flex:none;color:#f97316}
.kode-git-pane{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;color:var(--dsw-alias-label-primary);font-size:12px}
.kode-git-header{display:flex;flex-direction:column;gap:8px;padding:10px 12px 8px;border-bottom:.5px solid var(--dsw-alias-border-l3);flex:none}
.kode-git-branch-row{display:flex;align-items:center;gap:6px;min-width:0}
.kode-git-branch-row>svg{flex:none;color:#f97316}
.kode-git-branch-name{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.kode-git-pill{flex:none;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border:.5px solid var(--dsw-alias-border-l3)}
.kode-git-header-actions{display:flex;align-items:center;gap:4px;margin-left:auto;flex:none}
.kode-git-mode-tabs{display:inline-flex;align-items:center;padding:1px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l3)}
.kode-git-mode-tab{border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:600;padding:2px 7px;border-radius:5px;cursor:pointer}
.kode-git-mode-tab.is-active{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.kode-git-graph{display:flex;flex-direction:column;padding:2px 0 8px}
.kode-git-graph-block{min-width:0}
.kode-git-graph-row{position:relative;display:grid;grid-template-columns:max-content minmax(0,1fr);gap:7px;width:100%;min-height:52px;padding:0 8px 0 0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;text-align:left;cursor:pointer}
.kode-git-graph-row:hover,.kode-git-graph-row.is-selected{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-git-rail{position:relative;display:flex;justify-content:center;min-height:100%}
.kode-git-svg{position:absolute;inset:0;display:block;height:100%;overflow:visible}
.kode-git-line{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
.kode-git-node{position:absolute;z-index:1;top:50%;width:9px;height:9px;transform:translate(-50%,-50%);border:2px solid currentColor;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-base,#1e1e1e)}
.kode-git-node.is-working{width:12px;height:12px;background:currentColor}
.kode-git-node.is-merge{width:11px;height:11px}
.kode-git-lane-0{color:#f97316}.kode-git-lane-1{color:#3b82f6}.kode-git-lane-2{color:#22c55e}.kode-git-lane-3{color:#a855f7}.kode-git-lane-4{color:#ef4444}.kode-git-lane-5{color:#06b6d4}
.kode-git-graph-content{min-width:0;display:flex;flex-direction:column;gap:3px;padding:8px 0}
.kode-git-working-card{margin:4px 0;padding:7px 9px;border:1px solid color-mix(in srgb,#f97316 28%,transparent);border-radius:8px;background:color-mix(in srgb,#f97316 8%,transparent)}
.kode-git-graph-main{min-width:0;display:flex;align-items:center;gap:7px}
.kode-git-graph-main strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:12px}
.kode-git-graph-meta{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:10.5px}
.kode-git-ref-chips{display:flex;flex-wrap:wrap;gap:4px}
.kode-git-ref-chip{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:10px;font-weight:600;line-height:17px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border:.5px solid var(--dsw-alias-border-l3)}
.kode-git-ref-chip.is-head{background:color-mix(in srgb,#f97316 18%,transparent);color:#f97316;border-color:color-mix(in srgb,#f97316 40%,transparent)}
.kode-git-ref-chip.is-branch{background:color-mix(in srgb,#22c55e 14%,transparent);color:#22c55e;border-color:color-mix(in srgb,#22c55e 36%,transparent)}
.kode-git-ref-chip.is-remote{background:color-mix(in srgb,#3b82f6 14%,transparent);color:#60a5fa;border-color:color-mix(in srgb,#3b82f6 34%,transparent)}
.kode-git-ref-chip.is-tag{background:color-mix(in srgb,#eab308 16%,transparent);color:#eab308;border-color:color-mix(in srgb,#eab308 38%,transparent)}
.kode-git-expansion{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:7px;padding-right:6px}
.kode-git-expanded-rail{position:relative;align-self:stretch}
.kode-git-expanded-line{position:absolute;top:0;bottom:0;width:2px;transform:translateX(-50%);background:currentColor}
.kode-git-expanded{min-width:0;margin:0 0 8px;padding:4px 0 8px;border-bottom:.5px solid var(--dsw-alias-border-l3)}
.kode-git-commit-detail{display:flex;flex-direction:column;gap:6px}
.kode-git-commit-msg{margin:0;padding:6px 8px;max-height:92px;overflow:auto;border-radius:6px;background:var(--dsw-alias-bg-module-platform);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
.kode-git-commit-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 4px;font-size:11px}
.kode-git-commit-files{display:flex;flex-direction:column}
.kode-git-commit-file{cursor:pointer;padding-left:6px}
.kode-git-search{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary)}
.kode-git-search input{flex:1;min-width:0;border:0;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.kode-git-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.kode-git-lists{flex:1 1 auto;min-height:0;overflow:auto;padding:6px 0}
.kode-git-body.has-diff .kode-git-lists{flex:0 1 46%;min-height:110px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-git-section{display:flex;flex-direction:column}
.kode-git-section-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 10px 4px 8px}
.kode-git-section-toggle{display:flex;align-items:center;gap:5px;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:700;letter-spacing:.03em;text-transform:uppercase;cursor:pointer;padding:2px 0}
.kode-git-section-toggle:hover{color:var(--dsw-alias-label-primary)}
.kode-git-count{padding:0 6px;border-radius:999px;font-size:10px;font-weight:600;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.kode-git-tree{display:flex;flex-direction:column}
.kode-git-row{display:flex;align-items:center;gap:5px;min-height:26px;padding:2px 10px 2px calc(12px + var(--kode-git-depth,0) * 14px);box-sizing:border-box;width:100%;border:0;background:none;color:var(--dsw-alias-label-primary);font:inherit;text-align:left}
.kode-git-row.is-dir{cursor:pointer;color:var(--dsw-alias-label-secondary);font-weight:500}
.kode-git-row.is-dir:hover,.kode-git-row.is-file:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-git-row.is-selected{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 14%,transparent)}
.kode-git-folder-icon{flex:none;color:#eab308}
.kode-git-dir-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.kode-git-row-main{flex:1 1 auto;min-width:0;display:flex;align-items:baseline;gap:6px;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;padding:2px 0;overflow:hidden}
.kode-git-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0;max-width:100%}
.kode-git-file-dir{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.kode-git-stat{display:inline-flex;align-items:center;gap:4px;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:10px;font-variant-numeric:tabular-nums;flex:none}
.kode-git-stat .is-add{color:#22c55e}.kode-git-stat .is-del{color:#ef4444}
.kode-git-row-actions{display:inline-flex;align-items:center;gap:2px;flex:none;opacity:0;pointer-events:none;transition:opacity 100ms ease}
.kode-git-row:hover .kode-git-row-actions,.kode-git-row.is-selected .kode-git-row-actions,.kode-git-row:focus-within .kode-git-row-actions,.kode-git-row.is-confirming .kode-git-row-actions{opacity:1;pointer-events:auto}
.kode-git-mini-btn{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;border:.5px solid var(--dsw-alias-border-l3);border-radius:5px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:600;line-height:1;cursor:pointer}
.kode-git-mini-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.kode-git-mini-btn.is-danger:hover:not(:disabled){color:#ef4444;border-color:color-mix(in srgb,#ef4444 45%,transparent)}
.kode-git-mini-btn:disabled{opacity:.45;cursor:default}
.kode-git-badge{width:16px;text-align:center;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;font-weight:700;flex:none;color:#94a3b8}
.kode-git-badge.is-M{color:#f59e0b}.kode-git-badge.is-A,.kode-git-badge.is-U{color:#22c55e}.kode-git-badge.is-D{color:#ef4444}.kode-git-badge.is-R,.kode-git-badge.is-C{color:#3b82f6}
.kode-git-empty{margin:0;padding:10px 14px;font-size:12px}
.kode-git-commits{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.kode-git-commit-row{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;width:100%;border:0;background:none;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;padding:6px 12px;cursor:pointer}
.kode-git-commit-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-git-commit-row.is-selected{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 14%,transparent)}
.kode-git-commit-hash{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;color:#f97316;grid-row:1 / span 2;align-self:center}
.kode-git-commit-subject{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-git-commit-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-git-more-btn{width:calc(100% - 16px);margin:4px 8px 2px;padding:7px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:600;cursor:pointer;text-align:center}
.kode-git-more-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.kode-git-more-btn:disabled{opacity:.5;cursor:default}
.kode-git-more-error{margin:4px 12px 0;font-size:11px;color:#ef4444}
.kode-git-diff{flex:1 1 54%;min-height:140px;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base)}
.kode-git-diff-head{display:flex;align-items:center;gap:6px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-module-platform);flex:none}
.kode-git-scope-pill{flex:none;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary)}
.kode-git-scope-pill.is-staged{color:#22c55e;background:color-mix(in srgb,#22c55e 14%,transparent)}
.kode-git-scope-pill.is-unstaged{color:#f59e0b;background:color-mix(in srgb,#f59e0b 14%,transparent)}
.kode-git-scope-pill.is-untracked{color:#3b82f6;background:color-mix(in srgb,#3b82f6 14%,transparent)}
.kode-git-diff-path{flex:1 1 auto;min-width:0;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-git-diff-body{flex:1 1 auto;min-height:0;overflow:auto}
.kode-git-diff-pre{margin:0;padding:6px 0;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:1.5;tab-size:2;white-space:pre;min-width:max-content}
.kode-git-diff-line{display:block;padding:0 10px}
.kode-git-diff-line.is-add{background:color-mix(in srgb,#22c55e 15%,transparent);color:color-mix(in srgb,#22c55e 85%,var(--dsw-alias-label-primary))}
.kode-git-diff-line.is-del{background:color-mix(in srgb,#ef4444 15%,transparent);color:color-mix(in srgb,#ef4444 85%,var(--dsw-alias-label-primary))}
.kode-git-diff-line.is-hunk{background:color-mix(in srgb,#3b82f6 12%,transparent);color:#60a5fa}
.kode-git-diff-line.is-meta{color:var(--dsw-alias-label-tertiary)}
@media (max-width:1040px){.kode-kanban-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media (max-width:620px){.kode-kanban-grid{grid-template-columns:minmax(0,1fr)}}
@container (max-width:600px){.kode-bot-pane-columns{grid-template-columns:minmax(0,1fr)}.kode-bot-asset-previews{grid-template-columns:minmax(0,1fr)}.kode-bot-row-control,.kode-bot-row-control.is-wide{flex:1 1 100%}}
.kode-memory-page{container-type:inline-size;width:100%;--kode-mem-purple:#6557d3;--kode-mem-purple-soft:rgba(101,87,211,.10);--kode-mem-cyan:#008978;--kode-mem-cyan-soft:rgba(0,137,120,.10);--kode-mem-rose:#c5516d;--kode-mem-rose-soft:rgba(197,81,109,.10);--kode-mem-blue:#2b6ec7;--kode-mem-blue-soft:rgba(43,110,199,.10);--kode-mem-amber:#b86904;--kode-mem-amber-soft:rgba(201,119,9,.11);--kode-mem-green:#0d9468;--kode-mem-green-soft:rgba(13,148,104,.10);--kode-mem-code-bg:#f4f7fc;--kode-mem-code-head-bg:#e9eff8;--kode-mem-code-inline-bg:rgba(43,110,199,.085);--kode-mem-code-inline-border:rgba(43,110,199,.18);--kode-mem-code-inline-ink:#1e4b8f;--kode-mem-diff-del-bg:rgba(197,81,109,.085);--kode-mem-diff-del-mark:rgba(197,81,109,.22);--kode-mem-diff-add-bg:rgba(13,148,104,.085);--kode-mem-diff-add-mark:rgba(13,148,104,.22);--kode-mem-elevated:var(--dsw-alias-bg-base,#ffffff);--kode-mem-clamp-fade:var(--dsw-alias-settings-card-fill,#f8fafd);--kode-mem-approve-bg:#0d8259;--kode-mem-approve-hover:#0a6e4b}
body[data-ds-dark-theme] .kode-memory-page{--kode-mem-purple:#ab9aff;--kode-mem-purple-soft:rgba(171,154,255,.15);--kode-mem-cyan:#4dd9bd;--kode-mem-cyan-soft:rgba(77,217,189,.15);--kode-mem-rose:#ff809a;--kode-mem-rose-soft:rgba(255,128,154,.15);--kode-mem-blue:#70b6ff;--kode-mem-blue-soft:rgba(112,182,255,.15);--kode-mem-amber:#ffb859;--kode-mem-amber-soft:rgba(255,184,89,.15);--kode-mem-green:#38c99a;--kode-mem-green-soft:rgba(56,201,154,.14);--kode-mem-code-bg:#0e131e;--kode-mem-code-head-bg:#151c2c;--kode-mem-code-inline-bg:rgba(112,182,255,.11);--kode-mem-code-inline-border:rgba(112,182,255,.22);--kode-mem-code-inline-ink:#b9d7ff;--kode-mem-diff-del-bg:rgba(255,128,154,.14);--kode-mem-diff-del-mark:rgba(255,128,154,.30);--kode-mem-diff-add-bg:rgba(56,201,154,.13);--kode-mem-diff-add-mark:rgba(56,201,154,.28);--kode-mem-elevated:var(--dsw-alias-bg-layer-2,#1e2433);--kode-mem-clamp-fade:var(--dsw-alias-settings-card-fill,#181e2c);--kode-mem-approve-bg:#147a55;--kode-mem-approve-hover:#188c62}
.kode-memory-page>.kode-settings-brand{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}.kode-memory-page .kode-settings-brand-avatar{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 16%,transparent),var(--kode-mem-purple-soft));border:1px solid var(--dsw-alias-border-l2)}.kode-memory-page .kode-settings-brand-meta{gap:1px}.kode-memory-page .kode-settings-brand-meta h2{margin:0;font-size:15.5px;font-weight:700;line-height:1.3;letter-spacing:-.015em}.kode-memory-subtitle{margin:0;font-size:11.5px;line-height:1.4;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kode-memory-brand-controls{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;margin-inline-start:auto}.kode-memory-page .kode-memory-refresh-btn{height:28px;min-height:28px;padding:0 9px;gap:5px;font-size:12px}
.kode-memory-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:10px}.kode-memory-toolbar>.kode-settings-nav{margin:0}.kode-memory-page .kode-memory-toolbar{padding-bottom:9px;border-bottom:1px solid var(--dsw-alias-border-l2)}.kode-memory-page .kode-memory-toolbar>.kode-settings-nav{display:inline-flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-settings-card-fill)}.kode-memory-page .kode-memory-toolbar>.kode-settings-nav button{min-height:28px;padding:3px 10px;border:0;border-radius:6px;font-size:12.5px}.kode-memory-page .kode-memory-toolbar>.kode-settings-nav button[aria-current=page]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 3px rgba(16,28,53,.12)}.kode-memory-page .kode-settings-section{gap:10px}.kode-memory-header-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}.kode-memory-host-picker{width:136px;max-width:100%}.kode-memory-host-picker .kode-field{margin:0}.kode-memory-host-picker select{height:28px;min-height:28px;font-size:12px;padding-block:0}
.kode-memory-status-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}.kode-memory-status-dot[data-tone=ok]{background:var(--kode-mem-green);box-shadow:0 0 0 2.5px var(--kode-mem-green-soft)}.kode-memory-status-dot[data-tone=syncing]{background:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,transparent)}.kode-memory-status-dot[data-tone=error]{background:var(--dsw-alias-state-error-primary,#e5484d);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 18%,transparent)}
.kode-memory-energy-inline{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;min-width:0;margin-inline-start:auto}.kode-memory-energy-label{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;margin-inline-end:1px}.kode-memory-energy-expand{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border-radius:999px;border:1px dashed var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:550;white-space:nowrap;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}.kode-memory-energy-expand:hover,.kode-memory-energy-expand[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-style:solid}.kode-memory-energy-expand.is-all-full{border-style:solid;border-color:color-mix(in srgb,var(--kode-mem-green) 36%,var(--dsw-alias-border-l2));background:var(--kode-mem-green-soft);color:var(--kode-mem-green)}.kode-memory-energy-expand.is-all-full:hover{background:color-mix(in srgb,var(--kode-mem-green) 18%,transparent)}.kode-memory-energy-tray{display:flex;flex-direction:column;gap:8px;margin-bottom:10px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-border-l2)}.kode-memory-energy-tray-head{display:flex;align-items:center;justify-content:space-between;gap:6px 10px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}.kode-memory-energy-tray-title strong{color:var(--dsw-alias-label-primary);font-weight:600}.kode-memory-energy-tray-meta{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary)}.kode-memory-energy-tray-close{border:0;background:transparent;padding:2px 7px;border-radius:6px;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-secondary);cursor:pointer}.kode-memory-energy-tray-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.kode-memory-energy-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px}.kode-memory-energy-cell{display:flex;align-items:center;gap:6px;min-width:0;width:100%;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);font:inherit;font-size:11.5px;color:var(--dsw-alias-label-secondary);cursor:pointer;text-align:left;transition:border-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease}.kode-memory-energy-cell:hover{border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-interactive-bg-hover)}.kode-memory-energy-cell .kode-memory-energy-author{flex:1;max-width:none}.kode-memory-energy-cell[data-state=deducted]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 34%,var(--dsw-alias-border-l2))}.kode-memory-energy-cell[data-low=true]{border-color:color-mix(in srgb,var(--kode-mem-amber) 50%,transparent);background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber)}.kode-memory-energy-cell[data-low=true] .kode-memory-energy-author{color:var(--kode-mem-amber);font-weight:600}.kode-memory-energy-cell[data-active=true],.kode-memory-energy-pill[data-active=true]{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 12%,var(--dsw-alias-bg-base))}.kode-memory-energy-cell:focus-visible,.kode-memory-energy-pill:focus-visible,.kode-memory-energy-expand:focus-visible,.kode-memory-filter-clear:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-memory-queue-bar{display:flex;align-items:center;justify-content:space-between;gap:6px 10px;flex-wrap:wrap;min-height:26px;padding:0 2px;font-size:12px;color:var(--dsw-alias-label-secondary)}.kode-memory-queue-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}.kode-memory-queue-title{font-weight:600;color:var(--dsw-alias-label-primary)}.kode-memory-queue-hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}.kode-memory-queue-right{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;margin-inline-start:auto}.kode-memory-queue-metrics{display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;font-variant-numeric:tabular-nums}.kode-memory-queue-metric strong{color:var(--dsw-alias-label-primary);font-weight:650}.kode-memory-queue-metric[data-warn=true] strong{color:var(--kode-mem-amber)}.kode-memory-filter-chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 4px 0 8px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 40%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 12%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5);font-size:11px;font-weight:550;white-space:nowrap}.kode-memory-filter-count{font-family:ui-monospace,monospace;font-variant-numeric:tabular-nums;opacity:.85}.kode-memory-filter-clear{display:inline-flex;align-items:center;height:18px;padding:0 6px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:11px;cursor:pointer}.kode-memory-filter-clear:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,transparent)}.kode-memory-page .kode-memory-select-all{height:26px;min-height:26px;padding:0 9px;font-size:11.5px}.kode-memory-page .kode-memory-select-all[aria-pressed=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 45%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-memory-subject-icon{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;flex:none;font-size:10px;line-height:1}.kode-memory-subject-icon.is-digest{background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple)}
.kode-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.kode-memory-group{padding:10px 2px 2px;font-size:12px;font-weight:600}.kode-memory-group:first-child{padding-top:2px}.kode-memory-energy-author,.kode-memory-scope{display:inline-flex;align-items:center;gap:5px;min-width:0}.kode-memory-subject-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-memory-energy-bar[role=progressbar]{width:44px}
.kode-memory-energy-strip{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:1;min-width:0}.kode-memory-energy-pill{display:inline-flex;align-items:center;gap:5px;height:24px;min-height:24px;padding:0 8px 0 4px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));font:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;cursor:pointer;transition:border-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease}.kode-memory-energy-pill:hover{border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-interactive-bg-hover)}.kode-memory-energy-pill[data-state=deducted]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 34%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 9%,var(--dsw-alias-bg-base))}.kode-memory-energy-pill[data-low=true]{border-color:color-mix(in srgb,var(--kode-mem-amber) 55%,transparent);background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber);font-weight:600}.kode-memory-energy-author{max-width:116px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}.kode-memory-energy-pill[data-low=true] .kode-memory-energy-author{color:var(--kode-mem-amber)}.kode-memory-energy-bar{width:32px;height:4px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden;flex:none}.kode-memory-energy-bar>span{display:block;height:100%;border-radius:inherit;background:var(--kode-mem-green)}.kode-memory-energy-pill[data-state=deducted] .kode-memory-energy-bar>span,.kode-memory-energy-cell[data-state=deducted] .kode-memory-energy-bar>span{background:var(--dsw-alias-state-business-primary,#3d6ff5)}.kode-memory-energy-pill[data-low=true] .kode-memory-energy-bar>span,.kode-memory-energy-cell[data-low=true] .kode-memory-energy-bar>span{background:var(--kode-mem-amber)}.kode-memory-energy-val{font-family:ui-monospace,monospace;font-variant-numeric:tabular-nums;font-size:10.5px}
.kode-memory-content{display:flex;flex-direction:column;gap:12px;min-width:0}
.kode-memory-list-frame{container-type:inline-size;width:100%;min-width:0}.kode-memory-page .kode-memory-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}.kode-memory-page .kode-memory-grid>.kode-memory-group{grid-column:1/-1;padding:6px 2px 0}.kode-memory-page .kode-memory-grid>.kode-memory-card[data-editing=true],.kode-memory-page .kode-memory-grid>.kode-memory-card[data-span=true]{grid-column:1/-1}
.kode-memory-batch-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:8px 12px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill);border:.5px solid var(--dsw-alias-settings-card-stroke)}.kode-memory-batch-bar.is-floating{position:sticky;bottom:14px;z-index:12;align-self:center;width:fit-content;max-width:100%;border-radius:999px;padding:8px 14px;gap:12px;background:var(--kode-mem-elevated,var(--dsw-alias-bg-base));border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 55%,var(--dsw-alias-border-l2));box-shadow:0 10px 28px rgba(16,28,53,.18);backdrop-filter:blur(12px)}body[data-ds-dark-theme] .kode-memory-batch-bar.is-floating{box-shadow:0 12px 32px rgba(0,0,0,.48)}.kode-memory-check{display:inline-flex;align-items:center;gap:8px;font-size:12.5px;font-weight:550;cursor:pointer}.kode-memory-batch-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kode-memory-card{gap:0}.kode-memory-page .kode-memory-card{position:relative;display:flex;flex-direction:column;align-items:stretch;padding:0;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill);container-type:inline-size;overflow:visible;transition:border-color 140ms ease,box-shadow 140ms ease,background-color 140ms ease}.kode-memory-page .kode-memory-card::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:var(--dsw-alias-state-business-primary,#3d6ff5);pointer-events:none}.kode-memory-page .kode-memory-card[data-kind=invariant]::before{background:var(--kode-mem-purple)}.kode-memory-page .kode-memory-card[data-kind=recipe]::before{background:var(--kode-mem-cyan)}.kode-memory-page .kode-memory-card[data-kind=dead_end]::before{background:var(--kode-mem-rose)}.kode-memory-page .kode-memory-card[data-kind=preference]::before{background:var(--kode-mem-blue)}.kode-memory-page .kode-memory-card[data-kind=gotcha]::before{background:var(--kode-mem-amber)}.kode-memory-page .kode-memory-card[data-pending=true]{border-top:2px solid color-mix(in srgb,var(--kode-mem-amber) 72%,transparent)}.kode-memory-page .kode-memory-card[data-fact=true][data-health=needs_review]{border-color:color-mix(in srgb,var(--kode-mem-amber) 46%,var(--dsw-alias-border-l2))}.kode-memory-page .kode-memory-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 20%,var(--dsw-alias-border-l2))}.kode-memory-page .kode-memory-card[data-selected]{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 28%,transparent);outline:none}.kode-memory-page .kode-memory-card[data-highlighted=true]{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 42%,transparent)}.kode-memory-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px 10px;flex-wrap:wrap;min-width:0;padding:10px 14px 8px 16px;border-bottom:1px solid var(--dsw-alias-border-l3);font-size:11.5px;color:var(--dsw-alias-label-secondary)}.kode-memory-card-head-left{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}.kode-memory-card-head-right{display:inline-flex;align-items:center;gap:7px;flex-wrap:wrap;margin-inline-start:auto;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}.kode-memory-card-check{width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-state-business-primary,#3d6ff5);cursor:pointer;flex:none}.kode-memory-card-stage{display:flex;flex-direction:column;gap:8px;padding:12px 14px 10px 16px;min-width:0}.kode-memory-scope{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2);border-radius:999px}.kode-memory-kind-pill{font-weight:650;border-color:transparent;border-radius:999px}.kode-memory-kind-pill[data-kind=invariant]{background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple)}.kode-memory-kind-pill[data-kind=recipe]{background:var(--kode-mem-cyan-soft);color:var(--kode-mem-cyan)}.kode-memory-kind-pill[data-kind=dead_end]{background:var(--kode-mem-rose-soft);color:var(--kode-mem-rose)}.kode-memory-kind-pill[data-kind=preference]{background:var(--kode-mem-blue-soft);color:var(--kode-mem-blue)}.kode-memory-kind-pill[data-kind=gotcha]{background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber)}.kode-memory-supersedes-badge{border-color:transparent;border-radius:999px;font-weight:600;background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber)}.kode-memory-health-pill{font-weight:600;border-color:transparent}.kode-memory-health-pill[data-health=used]{background:var(--kode-mem-green-soft);color:var(--kode-mem-green)}.kode-memory-health-pill[data-health=needs_review]{background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber)}.kode-memory-health-pill[data-health=flagged]{background:var(--kode-mem-rose-soft);color:var(--kode-mem-rose)}.kode-memory-energy-inline{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);white-space:nowrap}.kode-memory-energy-inline[data-low=true]{color:var(--kode-mem-amber);font-weight:600}.kode-memory-energy-mini-bar{width:32px;height:4px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden;flex:none}.kode-memory-energy-mini-bar>span{display:block;height:100%;border-radius:inherit;background:var(--kode-mem-green)}.kode-memory-energy-inline[data-low=true] .kode-memory-energy-mini-bar>span{background:var(--kode-mem-amber)}.kode-memory-author-subject{display:inline-flex;align-items:center;min-width:0;max-width:176px;padding:1px 8px 1px 4px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-module-platform));font-size:11px;line-height:18px;color:var(--dsw-alias-label-primary)}.kode-memory-author-subject .kode-memory-energy-author{max-width:100%;gap:5px}.kode-memory-author-meta{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}.kode-memory-title{display:block;font-size:14.5px;font-weight:650;line-height:1.42;letter-spacing:-.01em;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}.kode-memory-meta{font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-memory-body{margin:0;padding:8px 10px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12.8px;line-height:1.58;white-space:pre-wrap;overflow-wrap:anywhere}.kode-memory-body.kode-mem-md-body{padding:0;border:0;border-radius:0;background:transparent;white-space:normal;overflow-wrap:break-word;word-break:normal;font-size:13px;line-height:1.62;min-width:0}.kode-mem-md-body>:first-child{margin-top:0}.kode-mem-md-body>:last-child{margin-bottom:0}.kode-mem-md-body p{margin:0 0 6px}.kode-mem-md-body ul,.kode-mem-md-body ol{margin:3px 0 6px;padding-left:20px;display:flex;flex-direction:column;gap:4px}.kode-mem-md-body li>ul,.kode-mem-md-body li>ol{margin:4px 0 2px}.kode-mem-md-body li{padding-left:2px;min-width:0}.kode-mem-md-body strong{font-weight:650;color:var(--dsw-alias-label-primary)}.kode-mem-md-body :not(pre)>code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11.5px;padding:1px 5px;border-radius:4px;background:var(--kode-mem-code-inline-bg);border:1px solid var(--kode-mem-code-inline-border);color:var(--kode-mem-code-inline-ink);overflow-wrap:anywhere}.kode-mem-md-preamble{margin-bottom:8px;display:flex;flex-direction:column;gap:5px}.kode-mem-sections{display:flex;flex-direction:column;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);overflow:hidden}.kode-mem-sections.is-meta{background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 76%,transparent)}.kode-mem-section-row{display:grid;grid-template-columns:48px minmax(0,1fr);gap:4px 10px;align-items:start;padding:9px 12px 9px 10px;border-left:3px solid transparent;min-width:0}.kode-mem-section-row+.kode-mem-section-row{border-top:1px solid var(--dsw-alias-border-l3)}.kode-mem-section-row[data-section=Rule]{border-left-color:var(--kode-mem-purple)}.kode-mem-section-row[data-section=Why]{border-left-color:var(--kode-mem-amber)}.kode-mem-section-row[data-section=How]{border-left-color:var(--kode-mem-cyan)}.kode-mem-section-row[data-section=meta]{border-left-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}.kode-mem-section-row:where([data-section=meta]){grid-template-columns:minmax(64px,auto) minmax(0,1fr)}.kode-mem-section-rail{display:flex;align-items:flex-start;justify-content:flex-start;min-width:0;padding-top:2px}.kode-mem-section-pill{display:inline-flex;align-items:center;justify-content:center;width:auto;min-width:0;padding:1px 7px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;font-weight:700;letter-spacing:.02em;line-height:17px;white-space:nowrap}.kode-mem-section-pill[data-key=Rule]{background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple)}.kode-mem-section-pill[data-key=Why]{background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber)}.kode-mem-section-pill[data-key=How]{background:var(--kode-mem-cyan-soft);color:var(--kode-mem-cyan)}.kode-mem-section-pill[data-key=meta]{font-family:inherit;font-weight:600;letter-spacing:0;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l2)}.kode-mem-section-content{min-width:0;display:flex;flex-direction:column;gap:5px}.kode-mem-section-content>:first-child{margin-top:0}.kode-mem-section-content>:last-child{margin-bottom:0}.kode-mem-md-link{color:var(--dsw-alias-state-business-primary,#3d6ff5);text-decoration:none;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 35%,transparent)}.kode-mem-md-link:hover{border-bottom-color:currentColor}.kode-mem-md-link::after{content:" ↗";font-size:10px;opacity:.78}.kode-mem-md-blocked{color:var(--dsw-alias-label-secondary)}.kode-mem-ref-chip{display:inline-flex;align-items:center;gap:4px;padding:0 6px;margin:0 1px;border-radius:5px;border:1px solid color-mix(in srgb,var(--kode-mem-purple) 36%,transparent);background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple);font:inherit;font-size:11.5px;font-weight:550;line-height:19px;vertical-align:baseline;cursor:pointer;transition:filter 120ms ease}.kode-mem-ref-chip:hover{filter:brightness(1.08)}.kode-mem-ref-chip.is-static{cursor:default}.kode-mem-ref-chip code{all:unset;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10px;opacity:.82}.kode-mem-ref-chip.is-contradicts{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,var(--kode-mem-amber)) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,var(--kode-mem-amber)) 12%,transparent);color:var(--dsw-alias-state-error-primary,var(--kode-mem-amber))}.kode-mem-codeblock{margin:6px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--kode-mem-code-bg);overflow:hidden;min-width:0}.kode-mem-codeblock-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 10px;background:var(--kode-mem-code-head-bg);border-bottom:1px solid var(--dsw-alias-border-l3);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}.kode-mem-codeblock-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:11px;padding:1px 6px;border-radius:4px;cursor:pointer}.kode-mem-codeblock-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.kode-mem-codeblock pre{margin:0;padding:8px 11px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11.5px;line-height:1.55;overflow-x:auto;white-space:pre;color:var(--dsw-alias-label-primary);scrollbar-width:thin}.kode-mem-codeblock pre>code{all:unset;font:inherit}.kode-mem-codeblock[data-folded=true] pre{max-height:98px;overflow-y:hidden}.kode-mem-codeblock-foldbar{display:flex;align-items:center;justify-content:center;width:100%;border:0;border-top:1px solid var(--dsw-alias-border-l3);background:color-mix(in srgb,var(--kode-mem-code-head-bg) 75%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5);font:inherit;font-size:11.5px;font-weight:550;padding:4px 8px;cursor:pointer}.kode-mem-codeblock-foldbar:hover{background:var(--dsw-alias-interactive-bg-hover)}.kode-memory-diff-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}.kode-memory-diff-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:8px;background:var(--kode-mem-amber-soft);font-size:11.5px;color:var(--kode-mem-amber);font-weight:600}.kode-memory-diff-bar-title{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}.kode-memory-diff-switch{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:7px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2)}.kode-memory-diff-switch button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:3px 8px;border-radius:5px;font:inherit;font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap}.kode-memory-diff-switch button[aria-pressed=true]{background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(16,28,53,.12)}.kode-memory-diff-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;min-width:0}.kode-memory-diff-pair[data-mode=unified]{grid-template-columns:minmax(0,1fr)}.kode-memory-diff-box{display:flex;flex-direction:column;gap:6px;min-width:0;border-radius:9px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2)}.kode-memory-diff-box.is-old{background:var(--kode-mem-diff-del-bg);border-color:color-mix(in srgb,var(--kode-mem-rose) 30%,transparent)}.kode-memory-diff-box.is-new{background:var(--kode-mem-diff-add-bg);border-color:color-mix(in srgb,var(--kode-mem-green) 30%,transparent)}.kode-memory-diff-box .kode-mem-sections{background:color-mix(in srgb,var(--dsw-alias-bg-base) 44%,transparent);border-color:var(--dsw-alias-border-l3)}.kode-memory-diff-label{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;font-weight:700;letter-spacing:.02em;line-height:1.3}.kode-memory-diff-sub{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;font-weight:500;opacity:.82}.kode-memory-diff-box.is-old .kode-memory-diff-label{color:var(--kode-mem-rose)}.kode-memory-diff-box.is-new .kode-memory-diff-label{color:var(--kode-mem-green)}.kode-memory-diff-body{padding:0;border:0;background:transparent;font-size:12.5px;line-height:1.58}.kode-mem-diff-del{background:var(--kode-mem-diff-del-mark);color:inherit;text-decoration:line-through;text-decoration-color:var(--kode-mem-rose);padding:0 2px;border-radius:3px}.kode-mem-diff-add{background:var(--kode-mem-diff-add-mark);color:inherit;text-decoration:none;padding:0 2px;border-radius:3px}.kode-memory-sources{display:flex;flex-direction:column;min-width:0}.kode-memory-meta-row-main{display:flex;align-items:center;gap:5px 8px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}.kode-memory-rationale-text{margin:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:break-word}.kode-memory-health-summary{font-variant-numeric:tabular-nums;white-space:nowrap}.kode-memory-health-summary[data-warn=true]{color:var(--kode-mem-amber);font-weight:600}.kode-memory-conflict-pill{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:5px;border:1px solid color-mix(in srgb,var(--kode-mem-amber) 46%,transparent);background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber);font:inherit;font-size:11px;font-weight:600;line-height:17px;white-space:nowrap;cursor:pointer}.kode-memory-conflict-pill:hover{filter:brightness(1.06)}.kode-memory-source-pill{display:inline-block;vertical-align:middle;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-memory-path-chip{display:inline-flex;align-items:center;max-width:100%;padding:1px 7px;border-radius:5px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kode-memory-path-more{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}.kode-memory-detail-toggle{margin-inline-start:auto;border:0;background:transparent;padding:2px 6px;border-radius:5px;font:inherit;font-size:11px;color:var(--dsw-alias-label-tertiary);cursor:pointer;white-space:nowrap}.kode-memory-detail-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.kode-memory-detail-box{display:flex;flex-direction:column;gap:5px;padding:8px 12px 9px 13px;border-top:1px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);font-size:11.5px;color:var(--dsw-alias-label-secondary)}.kode-memory-detail-kv{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;min-width:0}.kode-memory-detail-k{color:var(--dsw-alias-label-tertiary);min-width:58px;flex:none}.kode-memory-detail-k.is-conflict{color:var(--dsw-alias-state-error-primary,var(--kode-mem-amber));font-weight:600}.kode-memory-detail-v{min-width:0;overflow-wrap:anywhere}.kode-memory-detail-paths,.kode-memory-detail-refs{display:flex;flex-wrap:wrap;gap:4px;min-width:0}.kode-memory-session-link{display:inline-block;vertical-align:middle;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;margin:0;padding:0;border:0;background:transparent;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11px;font-weight:550;line-height:1.5;color:var(--dsw-alias-state-business-primary,#3d6ff5);cursor:pointer;text-decoration:none}.kode-memory-meta-row-main>.kode-memory-session-link,.kode-memory-meta-row-main>.kode-memory-source-pill{max-width:min(260px,100%)}.kode-memory-session-link.is-full{max-width:none;white-space:normal;overflow-wrap:anywhere}.kode-memory-session-link:hover{text-decoration:underline}.kode-memory-supersedes{margin:0;font-size:12px;color:var(--kode-mem-amber)}.kode-memory-card-footer{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:9px 14px 11px 16px;border-top:1px solid var(--dsw-alias-border-l3);margin-top:auto}.kode-memory-tags{display:flex;flex-wrap:wrap;gap:5px;min-width:0}.kode-memory-tag{border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}.kode-memory-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:2px}.kode-memory-page .kode-memory-actions{margin-inline-start:auto;padding-top:0}.kode-memory-approve-btn{background:var(--kode-mem-approve-bg);border-color:var(--kode-mem-approve-bg);color:#ffffff}.kode-memory-approve-btn:hover:not(:disabled){background:var(--kode-mem-approve-hover);border-color:var(--kode-mem-approve-hover)}.kode-memory-more-wrap{position:relative;display:inline-flex}.kode-memory-more-trigger{min-width:26px;padding-inline:6px}.kode-memory-more-menu{position:absolute;right:0;bottom:calc(100% + 5px);z-index:35;min-width:162px;padding:4px;border-radius:9px;background:var(--kode-mem-elevated,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));box-shadow:0 12px 32px rgba(16,28,53,.22);display:flex;flex-direction:column;gap:2px}body[data-ds-dark-theme] .kode-memory-more-menu{box-shadow:0 12px 32px rgba(0,0,0,.52)}.kode-memory-more-menu button{border:0;background:transparent;text-align:left;padding:6px 9px;border-radius:6px;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}.kode-memory-more-menu button:hover{background:var(--dsw-alias-interactive-bg-hover)}.kode-memory-more-menu button.is-danger{color:var(--dsw-alias-state-error-primary)}.kode-memory-reason-form,.kode-memory-editor{display:flex;flex-direction:column;gap:8px;padding:10px 14px 12px 16px;border-top:1px solid var(--dsw-alias-border-l3)}.kode-memory-empty{align-items:flex-start;padding:20px 16px}.kode-memory-notice{margin:0;font-size:13px;overflow-wrap:anywhere}.kode-memory-ref-notice{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-radius:9px;border:1px solid color-mix(in srgb,var(--kode-mem-amber) 45%,var(--dsw-alias-border-l2));background:var(--kode-mem-amber-soft);color:var(--dsw-alias-label-primary);font-size:12px}.kode-memory-ref-notice-close{margin-inline-start:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;padding:2px 6px;border-radius:5px;cursor:pointer}.kode-memory-ref-notice-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.kode-memory-ref-preview{position:fixed;right:20px;bottom:20px;z-index:60;width:min(440px,calc(100vw - 32px));max-height:min(420px,70dvh);display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:var(--kode-mem-elevated,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));box-shadow:0 14px 36px rgba(16,28,53,.24);overflow:auto}body[data-ds-dark-theme] .kode-memory-ref-preview{box-shadow:0 16px 40px rgba(0,0,0,.56)}.kode-memory-ref-preview-head{display:flex;align-items:center;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l3)}.kode-memory-ref-preview-kicker{font-size:11.5px;font-weight:650;color:var(--kode-mem-purple)}.kode-memory-ref-preview-close{margin-inline-start:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;padding:2px 6px;border-radius:6px;cursor:pointer}.kode-memory-ref-preview-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.kode-memory-ref-preview-state{margin:4px 0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}.kode-memory-ref-preview-body{display:flex;flex-direction:column;gap:8px;min-width:0}.kode-memory-ref-preview-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.kode-memory-ref-preview-title{font-size:13.5px;font-weight:650;line-height:1.4;color:var(--dsw-alias-label-primary)}.kode-memory-ref-preview-body .kode-mem-md-body.is-preview{max-height:200px;overflow:auto}.kode-memory-ref-preview-foot{display:flex;justify-content:flex-end;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l3)}
.kode-memory-search-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kode-memory-search-input-wrap{position:relative;flex:1 1 220px;min-width:0;display:flex;align-items:center}.kode-memory-search-icon{position:absolute;left:11px;color:var(--dsw-alias-label-tertiary);pointer-events:none}.kode-memory-search-bar input{flex:1 1 220px;width:100%;min-width:0;height:36px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}.kode-memory-search-input-wrap input{padding-left:32px}.kode-memory-search-bar select{min-width:0;max-width:100%;height:36px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
@container (max-width:820px){.kode-memory-subtitle,.kode-memory-page .kode-digest-trigger-summary,.kode-memory-energy-label{display:none}.kode-memory-energy-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}}
@container (max-width:720px){.kode-memory-page .kode-memory-grid{grid-template-columns:minmax(0,1fr)}}
@container (max-width:640px){.kode-memory-diff-pair{grid-template-columns:minmax(0,1fr)}}
@container (max-width:520px){.kode-memory-refresh-label{display:none}.kode-memory-brand-controls,.kode-memory-energy-inline{width:100%;justify-content:flex-start}.kode-memory-energy-grid .kode-memory-energy-bar{width:24px}}
@container (max-width:480px){.kode-mem-section-row{grid-template-columns:minmax(0,1fr);gap:5px;padding:8px 10px}.kode-mem-section-rail{padding-top:0}}
@container (max-width:380px){.kode-memory-diff-pair{grid-template-columns:minmax(0,1fr)}}
@container (max-width:340px){.kode-memory-energy-grid{grid-template-columns:minmax(0,1fr)}}
@media (max-width:820px){.kode-memory-subtitle,.kode-memory-page .kode-digest-trigger-summary,.kode-memory-energy-label{display:none}.kode-memory-energy-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}}
@media (max-width:720px){.kode-memory-page .kode-memory-grid,.kode-memory-diff-pair{grid-template-columns:minmax(0,1fr)}.kode-memory-batch-bar.is-floating{border-radius:14px}}
html[data-kode-embed] body{-webkit-user-select:none;user-select:none;cursor:default}html[data-kode-embed] :is(input,textarea,[contenteditable]:not([contenteditable=false]),[data-chat-flow],pre,code){-webkit-user-select:text;user-select:text;cursor:auto}
.kode-brand-mark{position:relative;flex:none;display:block;color:var(--dsw-alias-label-primary,#EDEFEB);user-select:none}
.kode-brand-mark>*{position:absolute;inset:0;display:block;width:100%;height:100%}
.kode-brand-ink{background:currentColor;-webkit-mask:var(--kode-brand-ink) center/contain no-repeat;mask:var(--kode-brand-ink) center/contain no-repeat}
.kode-brand-mark>img{object-fit:contain;-webkit-user-drag:none}
.kode-brand-name{display:inline-flex;align-items:center;box-sizing:border-box;height:30px;font-size:13px;font-weight:600;line-height:18px;transform:none;letter-spacing:-0.01em;white-space:nowrap;user-select:none;color:var(--dsw-alias-label-secondary,#A8AEA7);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Avenir Next",system-ui,sans-serif}
.kode-hero-brand-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-primary,#EDEFEB);user-select:none}
.kode-sidebar-brand-mark{display:inline-flex;align-items:center;gap:5px;margin-inline-start:0}
[class*="brandIdentity"]:has(.kode-brand-name){gap:3px;height:32px}
[class*="brandName"]:has(>.kode-brand-name){height:32px}
html:not([data-windows-titlebar]) [class*="root"]:not([class*="collapsed"]):has(.kode-sidebar-brand-mark)>[class*="logoRow"]{box-sizing:border-box;height:auto;margin-inline:calc(var(--dsh-sidebar-paint-inset,0px) + 1px);margin-block-end:8px;padding:8px 0 10px;border-bottom:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,0.16))}
[data-sidebar-toggle] .kode-sidebar-brand-mark{width:28px!important;height:28px!important;margin-inline-start:0;border-radius:7px;background:url("/api/kode/avatars/media?type=kode&state=idle") center/30px 30px no-repeat}
[data-sidebar-toggle] .kode-sidebar-brand-mark>*{display:none}
/* S1/S2/S4 + Option 1 Floating Glass Sidebar tokens & light Chrome contrast (unified with U1 session panel glass). */
:root,body{
  --kode-chrome-seam:rgba(15,23,42,.08);
  --kode-float-sidebar-bg:rgba(255,255,255,.74);
  --kode-float-sidebar-blur:blur(28px) saturate(190%);
  --kode-float-sidebar-motion-bg:rgba(255,255,255,.88);
}
body:not([data-ds-dark-theme]){--dsw-specific-sidebar-fill:#eef1f6}
body[data-ds-dark-theme]{
  --kode-chrome-seam:var(--dsw-alias-border-l3,rgba(255,255,255,.08));
  --kode-float-sidebar-bg:rgba(20,24,36,.68);
  --kode-float-sidebar-motion-bg:rgba(20,24,36,.84);
}
/* S2: Activity reminders moved to compact bell icon next to bottom-left account row; hide duplicate panelList row while preserving slot registration, main route, and original Memory/panelList placement. */
[class*="panelEntry"]:has([data-kode-activity-nav]){display:none}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]){align-items:center;padding:12px 10px 8px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="logoRow"],
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="newSessionRow"],
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelList"]{margin-bottom:8px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="logoRow"]{display:flex;flex-direction:column;align-items:center;width:100%}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="logoRow"]::after{content:"";display:block;width:22px;height:1px;margin:8px auto 0;background:var(--dsw-alias-border-l3,rgba(127,127,127,.22))}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelList"]{display:flex;flex-direction:column;align-items:center;width:100%;gap:4px}
[class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelEntry"] [class*="panelRow"]{padding:0}
[class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelList"] [class*="panelRow"]{width:38px;height:38px;justify-content:center;border-radius:10px}
[class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelTrailing"]{right:2px;top:2px;pointer-events:none}
[class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="panelTrailing"] .kode-bot-badge{box-sizing:border-box;min-width:15px;height:15px;padding:0 4px;border-radius:999px;font-size:9.5px;line-height:15px;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill)}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="scrollArea"]{min-height:0;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;margin-inline:-10px;padding-inline:10px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="scrollArea"]::-webkit-scrollbar{display:none}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="regionArea"]{flex:0 0 auto;display:flex;flex-direction:column;align-items:center}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [data-sidebar-workspace-header]{margin-bottom:4px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [data-sidebar-workspace-header]+[class*="search"]{margin-bottom:8px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="footArea"]{align-items:center;gap:4px;padding-top:6px}
html:not([data-windows-titlebar]) [class*="root"][class*="collapsed"]:has([data-sidebar-toggle]) [class*="footArea"]::before{content:"";display:block;width:22px;height:1px;margin:0 auto 6px;background:var(--dsw-alias-border-l3,rgba(127,127,127,.22))}
.kode-brand-name-badge{transform:none;color:var(--dsw-alias-label-primary,#EDEFEB)}.kode-harness-badge{display:block;flex:none;margin-inline:1px;overflow:hidden}
/* Option 1 · Floating Glass Sidebar (1-1B / 1-2 / 1-3 + Bug #1 DOM drag-region avoidance):
   - 1-3 (no traffic lights: fullscreen / data-kode-traffic-lights="false" / non-embed / non-macOS):
     sidebar covers top:8px..bottom:8px in both expanded (236px+) and collapsed (52px) states; ◧ lives inside logoRow;
     topbar left island & header drag start align at left:calc(width+20px) (256px) expanded / 72px collapsed.
   - 1-1B (macOS windowed with traffic lights · expanded):
     sidebar glass card extends to top:8px enclosing traffic lights (x=20..80, y=20..34; symmetric 12px left/top from left:8px, top:8px);
     logoRow uses a compact two-row layout: upper drag band (~40px) clears traffic lights with +/◧ centered at y≈27px as no-drag;
     lower row retains the full Kode brand lockup aligned at x=20px above the device switcher.
   - 1-2 (macOS windowed with traffic lights · collapsed 52px):
     zero orphan button above the rail; 52px vertical glass island sits at top:48px (14pt below y=34) with ◧ inside row 1;
     topbar left island & header drag start at x=92px (12pt clear of x=80).
   - Bug #1: all centerCol headers start at --kode-header-drag-start so DOM-later HEADER drag rects never cover DOM-earlier sidebar +/◧ no-drag controls. */
html[data-kode-platform=macos] :is([data-window-drag-exclude],[data-window-drag-recall],[data-dockkit-float],[data-dockkit-divider],[data-dockkit-strip-chrome],[data-window-drag] [role=tab],[data-window-drag] [role=button],body>[data-document-portal]>*){-webkit-app-region:no-drag}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {
  --kode-macos-topbar-height:48px;
  --kode-float-sidebar-top:8px;
  --kode-float-sidebar-width:var(--kode-float-sidebar-expanded-width,236px);
  --kode-float-topbar-left:calc(var(--kode-float-sidebar-width) + 20px);
  --kode-header-drag-start:var(--kode-float-topbar-left);
  --kode-float-content-inset:calc(var(--kode-float-sidebar-width) + 16px);
  background:var(--dsw-alias-bg-base);
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed]:not([data-sidebar-drawer]) {
  --kode-float-sidebar-top:8px;
  --kode-float-sidebar-width:52px;
  --kode-float-topbar-left:72px;
  --kode-header-drag-start:72px;
  --kode-float-content-inset:68px;
}
html[data-kode-platform=macos][data-kode-embed]:not([data-fullscreen]):not([data-kode-fullscreen]):not([data-kode-traffic-lights="false"]) [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed]:not([data-sidebar-drawer]) {
  --kode-float-sidebar-top:48px;
  --kode-float-sidebar-width:52px;
  --kode-float-topbar-left:92px;
  --kode-header-drag-start:92px;
  --kode-float-content-inset:68px;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) {
  & > [class$="_centerCol"] {
    grid-column:1 / 3;
    background:var(--dsw-alias-bg-base);
    border-left:0;
  }
  & > [class$="_sidebarCol"] {
    position:absolute;
    left:8px;
    top:var(--kode-float-sidebar-top,8px);
    bottom:8px;
    z-index:30;
    width:var(--kode-float-sidebar-width,236px);
    height:auto;
    border-radius:16px;
    border-right:0;
    background:transparent;
    overflow:visible;
    transition:width 220ms cubic-bezier(.22,1,.36,1),top 220ms cubic-bezier(.22,1,.36,1);
  }
  & > [class$="_sidebarCol"]::before {
    content:"";
    position:absolute;
    inset:0;
    z-index:-1;
    border-radius:inherit;
    background:var(--kode-float-sidebar-bg,rgba(255,255,255,.74));
    border:1px solid var(--kode-float-border,rgba(15,23,42,.10));
    box-shadow:var(--kode-float-card-shadow,0 14px 36px rgba(15,23,42,.14),inset 0 1px 0 rgba(255,255,255,.94));
    backdrop-filter:var(--kode-float-sidebar-blur,blur(28px) saturate(190%));
    -webkit-backdrop-filter:var(--kode-float-sidebar-blur,blur(28px) saturate(190%));
    pointer-events:none;
  }
  & > [data-side=sidebar] {
    top:var(--kode-float-sidebar-top,8px);
    bottom:8px;
    z-index:35;
    width:10px;
    margin-left:-5px;
    transform:translateX(-36px);
    -webkit-app-region:no-drag;
  }
  &[data-sidebar-collapsed] > [data-side=sidebar] {
    display:none;
  }
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"][data-dragging]:not([data-sidebar-drawer]) {
  & > [class$="_sidebarCol"],
  & > [class$="_centerCol"] :is(header[data-window-drag],[data-conversation-scroll],[data-global-panel],.kode-shared-conversation > header,[data-conversation-content] > [data-width-handle]) {
    transition:none!important;
  }
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-slot=sidebar] > [class*="root"] {
  width:100%!important;
  height:100%;
  border-radius:16px;
  background:transparent!important;
  overflow:hidden;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-collapsed]):not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-slot=sidebar] > [class*="root"]:not([class*="collapsed"]) {
  padding:0 8px 8px;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-slot=sidebar] > [class*="root"][class*="collapsed"] {
  padding:6px;
  align-items:center;
}
/* In-flow ◧ toggle inside sidebar logoRow (expanded: 28x28 top-right; collapsed: 32x32 centered row 1).
   Immune to upstream SidebarRoot .fading > * parent opacity fade and .railIn .iconButton 49px slide-in. */
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-sidebar-toggle] {
  position:relative;
  left:auto;
  top:auto;
  z-index:2;
  box-sizing:border-box;
  width:28px;
  height:28px;
  min-width:28px;
  padding:0;
  border-radius:8px;
  border:0;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  background:transparent;
  color:var(--dsw-alias-label-secondary);
  -webkit-app-region:no-drag;
  opacity:1;
  transform:none;
  animation:none;
  transition:background-color 130ms ease,color 130ms ease,border-color 130ms ease;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-sidebar-toggle]:hover {
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));
  color:var(--dsw-alias-label-primary);
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-sidebar-toggle] {
  width:32px;
  height:32px;
  min-width:32px;
  border-radius:9.5px;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.10));
  border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.16));
  color:var(--dsw-alias-label-primary);
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-sidebar-toggle] [class*="railMark"] {
  display:none!important;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [data-sidebar-toggle] [class*="panelIcon"] {
  display:inline-flex!important;
  opacity:1!important;
}
@media(prefers-reduced-motion:reduce){
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"],
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [class*="fading"] > :has([data-sidebar-toggle]),
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [class*="fading"] > :has([data-sidebar-toggle]) > :not([data-sidebar-toggle]):not(:has([data-sidebar-toggle])),
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_centerCol"] :is(header[data-window-drag],[data-conversation-scroll],[data-global-panel],.kode-shared-conversation > header,[data-conversation-content] > [data-width-handle]) {
    transition:none!important;
  }
}
/* 1-3 expanded logoRow: 40px single-row chrome header with full Kode brand on left + ◧ on right. */
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"]:not([class*="collapsed"]) [class*="logoRow"][data-window-drag] {
  box-sizing:border-box;
  height:40px;
  min-height:40px;
  margin:0 -8px 6px;
  padding:0 8px 0 12px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  border-bottom:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,0.14));
  gap:6px;
  -webkit-app-region:drag;
}
/* 1-1B expanded logoRow (macOS windowed with traffic lights x=20..80, y=20..34):
   compact two-row layout — upper drag band (~40px) symmetrically encloses traffic lights (12px left/top from card edge, 14px below to Row 2) with right-aligned +/◧ centered at y≈27px as no-drag; lower row preserves the full Kode brand lockup aligned at x=20px above the device switcher. */
html[data-kode-platform=macos][data-kode-embed]:not([data-fullscreen]):not([data-kode-fullscreen]):not([data-kode-traffic-lights="false"]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"]:not([class*="collapsed"]) [class*="logoRow"][data-window-drag] {
  height:auto;
  min-height:38px;
  padding:5px 8px 7px 12px;
  flex-wrap:wrap;
  justify-content:flex-end;
  gap:0 4px;
}
html[data-kode-platform=macos][data-kode-embed]:not([data-fullscreen]):not([data-kode-fullscreen]):not([data-kode-traffic-lights="false"]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"]:not([class*="collapsed"]) [class*="logoRow"][data-window-drag] > :not([class*="brand"]) {
  order:1;
}
html[data-kode-platform=macos][data-kode-embed]:not([data-fullscreen]):not([data-kode-fullscreen]):not([data-kode-traffic-lights="false"]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"]:not([class*="collapsed"]) [class*="logoRow"][data-window-drag] > [class*="brand"] {
  order:2;
  flex:0 0 100%;
  width:100%;
  justify-content:flex-start;
  margin-top:7px;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"] [class*="logoRow"] :is(button,[role=button],[data-sidebar-toggle]) {
  -webkit-app-region:no-drag;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [class*="fading"] > :has([data-sidebar-toggle]) {
  opacity:1;
  transition:none;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [class*="fading"] > [class*="logoRow"][data-window-drag]:has([data-sidebar-toggle]) {
  border-bottom-color:transparent;
  transition:border-bottom-color 150ms var(--ds-ease-in-out,ease);
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"] [class*="fading"] > :has([data-sidebar-toggle]) > :not([data-sidebar-toggle]):not(:has([data-sidebar-toggle])) {
  opacity:0;
  transition:opacity 150ms var(--ds-ease-in-out,ease);
}
/* 1-2 & 1-3 collapsed logoRow: row 1 of the 52px vertical glass island hosting centered 32x32 ◧ expand toggle. */
html:not([data-windows-titlebar]) [data-sidebar-collapsed]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"][class*="collapsed"] [class*="logoRow"] {
  height:auto;
  min-height:32px;
  width:100%;
  margin:0 0 6px;
  padding:0;
  border:0;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  overflow:visible;
  -webkit-app-region:no-drag;
}
html:not([data-windows-titlebar]) [data-sidebar-collapsed]:not([data-sidebar-drawer]) [data-slot=sidebar] > [class*="root"][class*="collapsed"] [class*="logoRow"]::after {
  display:none;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] [data-phase] {
  background:transparent;
}
/* Bug #1: ordinary conversation header starts at --kode-header-drag-start so its drag box never overlaps sidebar +/◧ or traffic lights. */
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] [data-phase] header[data-window-drag] {
  box-sizing:border-box;
  background:transparent;
  border-bottom:0;
  min-height:var(--kode-macos-topbar-height,48px);
  margin-inline-start:var(--kode-header-drag-start,256px);
  padding:6px 16px 6px 0;
  align-items:center;
  transition:margin-inline-start 220ms cubic-bezier(.22,1,.36,1);
}
html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] [data-phase] header[data-window-drag]:has([data-conversation-tabs]) {
  padding-bottom:0;
}
html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) {
  & > [class$="_centerCol"] [data-phase] > [data-conversation-content],
  & > [class$="_centerCol"] [data-phase] > [data-slot-factory="conversation.content"] > [data-conversation-content] {
    box-sizing:border-box;
    background-color:var(--dsw-alias-bg-base);
    border:0;
    border-radius:0;
    margin:0;
    overflow:clip;
    isolation:isolate;
  }
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) {
  & > [class$="_centerCol"] [data-conversation-content] {
    --kode-effective-column-width:max(0px,calc(var(--dsh-conversation-column-width) - var(--kode-float-content-inset,252px)));
    --kode-effective-viewport-width:max(0px,calc(var(--dsh-conversation-viewport-width) - var(--kode-float-content-inset,252px)));
    --kode-effective-text-cap:max(0px,calc(var(--kode-effective-column-width) - 64px));
    --dsh-chat-content-width-resolved:min(
      var(--dsh-chat-user-width,clamp(680px,calc(var(--kode-effective-column-width) * 0.64),880px)),
      min(max(640px,calc(var(--kode-effective-column-width) - 176px)),var(--kode-effective-text-cap))
    );
    --dsh-chat-end-reserve-max:calc(
      var(--kode-effective-viewport-width) - var(--dsh-chat-content-width-resolved) - var(--dsh-composer-side-clearance) - 16px
    );
    --dsh-chat-end-inset-resolved:min(
      max(0px,calc((var(--dsh-chat-end-reserve-max) - var(--dsh-chat-end-reserve,0px)) * 10000000 + 1000px)),
      calc(2 * max(0px,var(--dsh-chat-end-reserve,0px) - (var(--kode-effective-viewport-width) - var(--dsh-chat-content-width-resolved)) / 2))
    );
  }
  & > [class$="_centerCol"] [data-conversation-content] > [data-width-handle="left"] {
    right:min(calc(100% - var(--kode-float-content-inset,252px)),calc(50% - var(--kode-float-content-inset,252px) / 2 + var(--dsh-chat-end-inset,0px) / 2 + var(--dsh-chat-content-width) / 2 + 24px));
    width:max(0px,min(10px,calc((100% - var(--kode-float-content-inset,252px) - var(--dsh-chat-end-inset,0px) - var(--dsh-chat-content-width)) / 2 - 24px - 24px)));
  }
  & > [class$="_centerCol"] [data-conversation-content] > [data-width-handle="right"] {
    left:min(100%,calc(50% + var(--kode-float-content-inset,252px) / 2 - var(--dsh-chat-end-inset,0px) / 2 + var(--dsh-chat-content-width) / 2 + 24px));
    width:max(0px,min(10px,calc((100% - var(--kode-float-content-inset,252px) + var(--dsh-chat-end-inset,0px) - var(--dsh-chat-content-width)) / 2 - 24px - 24px)));
  }
  & > [class$="_centerCol"] [data-conversation-content] > [data-width-handle][data-dragging] {
    transition:none!important;
  }
  & > [class$="_centerCol"] [data-conversation-scroll] {
    padding-inline-start:var(--kode-float-content-inset,252px);
  }
  & > [class$="_centerCol"] [data-global-panel] {
    box-sizing:border-box;
    background-color:var(--dsw-alias-bg-base);
    border:0;
    border-radius:0;
    margin:0;
    padding-top:var(--kode-macos-topbar-height,48px);
    padding-inline-start:var(--kode-float-content-inset,252px);
    overflow:clip;
    isolation:isolate;
  }
  & > [class$="_centerCol"] .kode-shared-conversation {
    background:var(--dsw-alias-bg-base);
  }
  & > [class$="_centerCol"] .kode-shared-conversation > header {
    box-sizing:border-box;
    min-height:var(--kode-macos-topbar-height,48px);
    margin-inline-start:var(--kode-header-drag-start,256px);
    padding:6px 16px 6px 0;
    border-bottom:0;
    background:transparent;
    transition:margin-inline-start 220ms cubic-bezier(.22,1,.36,1);
  }
  & > [class$="_centerCol"] .kode-shared-conversation > .kode-shared-messages,
  & > [class$="_centerCol"] .kode-shared-conversation > .kode-shared-composer {
    background:var(--dsw-alias-bg-base);
    border:0;
    border-radius:0;
    padding-inline-start:var(--kode-float-content-inset,252px);
  }
}
html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"][data-sidebar-drawer] {
  --dsh-frame-leading-clearance:calc(var(--kode-traffic-lights-inset,86px) + 44px);
  & > [class$="_centerCol"] [data-phase] > [data-conversation-content],
  & > [class$="_centerCol"] [data-phase] > [data-slot-factory="conversation.content"] > [data-conversation-content],
  & > [class$="_centerCol"] [data-global-panel] {
    box-sizing:border-box;
    background-color:var(--dsw-alias-bg-base);
    border-top:1px solid var(--dsw-alias-border-l3);
    overflow:clip;
    isolation:isolate;
  }
  & > [class$="_centerCol"] [data-global-panel] {
    margin-top:var(--kode-macos-topbar-height);
  }
}
html[data-kode-platform=macos] [data-sidebar-drawer] > [data-shell-leading] {
  top:5px;
  left:var(--kode-traffic-lights-inset,86px);
}
html[data-kode-embed] .kode-token-notch{display:none}
.kode-handoff-trigger{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px!important;padding:0 10px!important;white-space:nowrap}
.kode-model-control{min-width:0;max-width:min(360px,45cqw)}
.kode-model-control .kode-trigger{max-width:100%}
.kode-model-menu{min-width:240px}
.kode-model-menu .kode-option{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0}
.kode-model-menu .kode-option>.kode-secondary{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:160px}
[role=menu]:has(>[role=presentation]>*>[role=menuitem] .kode-model-choice){min-width:200px;animation:kode-model-submenu-in 140ms cubic-bezier(.3,.9,.25,1)}

.kode-model-choice-mark{display:inline-block;width:16px;height:16px}
@keyframes kode-model-submenu-in{from{opacity:0;translate:0 3px}}
@media(prefers-reduced-motion:reduce){[role=menu]:has(>[role=presentation]>*>[role=menuitem] .kode-model-choice){animation:none}}
[data-slot="conversation.input.right"] [data-composer-stat="activity"]{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;gap:0;min-width:0;width:24px;max-width:24px;margin-right:-8px;padding:0}
[data-slot="conversation.input.right"] [data-composer-stat="activity"] button{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;gap:0;width:24px;min-width:24px;height:24px;min-height:24px;margin:0;padding:0}
[data-slot="conversation.input.right"] [data-composer-stat="activity"] [class*="label"]{display:none}
@media(max-width:720px){.kode-handoff-trigger{width:32px;padding:0!important}.kode-handoff-trigger>span{display:none}.kode-model-control{max-width:48cqw}[data-slot="conversation.input.right"] [data-composer-stat="activity"]{max-width:24px}[data-slot="conversation.input.right"] [data-composer-stat="activity"] [class*="label"]{display:none}}
/* Settings polish: one type ramp, hairline rows, native control heights and a fixed dialog action layer. */
/* Kode dialogs: the body scrolls between a fixed header and the native action row. */
/* Kode settings and dialogs. */
.kode-project-source>.kode-field{width:100%;margin-bottom:8px}
.kode-hub-settings h4{margin:16px 0 0}
.kode-goal-sidebar .kode-field{flex:1;min-height:0}
.kode-goal-bar .kode-field{flex:1;min-width:160px}
.kode-hub-targets{display:flex;flex-wrap:wrap;gap:12px;border:0;padding:8px 0;margin:0}
.kode-hub-targets label{display:flex;align-items:center;gap:4px}
.kode-agent-row p{margin:0;overflow-wrap:anywhere}
.kode-relay-detail>.kode-config-note{margin:4px 0 0}
.kode-deployment-progress{height:4px;width:100%;overflow:hidden;border-radius:2px;background:var(--dsw-alias-border-l2)}
.kode-deployment-progress>span{display:block;width:100%;height:100%;background:var(--dsw-alias-label-primary);transform-origin:left center;transition:transform 280ms cubic-bezier(.16,1,.3,1)}
.kode-deployment-steps{list-style:none;padding:0;margin:20px 0;display:flex;flex-direction:column;gap:12px}
.kode-deployment-steps li{display:flex;gap:12px;align-items:flex-start;font-size:13px;line-height:1.5}
.kode-deployment-state{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:20px}
.kode-deployment-steps li[data-status=pending]{color:var(--dsw-alias-label-tertiary)}
.kode-deployment-steps small{display:block;font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-deployment-steps li[data-status=running]>div>span{font-weight:500}
.kode-deployment-steps li[data-status=done] .kode-deployment-state{animation:kode-step-complete 220ms cubic-bezier(.16,1,.3,1)}
.kode-disclosure-content>.kode-field{margin:0}
.kode-settings-group-title{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);margin:4px 0 -4px;display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-settings-group-title>svg{flex:none;color:var(--dsw-alias-label-secondary)}
/* One-word facts beside a label: kind/custom outline, monospace versions, soft state tints (tuned per theme for AA on 11px). */
.kode-settings-tag{--kode-tag:var(--dsw-alias-label-secondary);display:inline-flex;align-items:center;flex:none;box-sizing:border-box;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;padding:0 6px;border-radius:5px;font-size:11px;font-weight:400;line-height:18px;white-space:nowrap;color:var(--kode-tag);background:color-mix(in srgb,var(--kode-tag) 13%,transparent)}
.kode-settings-tag[data-tone=kind]{background:none;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l3)}
.kode-settings-tag[data-tone=version]{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:500;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform)}
.kode-settings-tag[data-tone=custom],.kode-settings-tag[data-tone=update],.kode-settings-tag[data-tone=info]{--kode-tag:#0969da}
.kode-settings-tag[data-tone=update]{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:500}
.kode-settings-tag[data-tone=success]{--kode-tag:#1a7f37}.kode-settings-tag[data-tone=warning]{--kode-tag:#9a6700}.kode-settings-tag[data-tone=error]{--kode-tag:#cf222e}.kode-settings-tag[data-tone=bot]{--kode-tag:#7c3aed;color:#5b21b6;background:rgba(124,58,237,.10);box-shadow:inset 0 0 0 .5px rgba(124,58,237,.30)}
body[data-ds-dark-theme] .kode-settings-tag{background:color-mix(in srgb,var(--kode-tag) 22%,transparent)}
body[data-ds-dark-theme] .kode-settings-tag[data-tone=kind]{background:none}body[data-ds-dark-theme] .kode-settings-tag[data-tone=version]{background:var(--dsw-alias-bg-module-platform)}
body[data-ds-dark-theme] .kode-settings-tag:is([data-tone=custom],[data-tone=update],[data-tone=info]){--kode-tag:#4493f8}
body[data-ds-dark-theme] .kode-settings-tag[data-tone=success]{--kode-tag:#3fb950}body[data-ds-dark-theme] .kode-settings-tag[data-tone=warning]{--kode-tag:#d29922}body[data-ds-dark-theme] .kode-settings-tag[data-tone=error]{--kode-tag:#f85149}body[data-ds-dark-theme] .kode-settings-tag[data-tone=bot]{--kode-tag:#a78bfa;color:#d8c8ff;background:rgba(167,139,250,.18);box-shadow:inset 0 0 0 .5px rgba(167,139,250,.32)}
.kode-settings-page .kode-integration-row strong,.kode-agent-name,.kode-service-status>strong{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px 6px}
.kode-agent-name>.kode-settings-tag,.kode-settings-group-title>.kode-settings-tag{margin-left:2px}
.kode-pairing-head{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:500}
.kode-avatar-dialog>:has(>.kode-avatar-editor){min-height:0;overflow-y:auto;overscroll-behavior:contain}
.kode-avatar-choice>span:last-child{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px}
.kode-avatar-choice:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-avatar-choice[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-brand-primary)}
.kode-avatar-choice:disabled{opacity:.5;cursor:default}
.kode-avatar-choice:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-fast-switch{position:relative;box-sizing:border-box;flex:none;width:36px;height:20px;padding:2px;border:0;border-radius:10px;background:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);cursor:pointer;transition:background-color 160ms ease}
.kode-fast-switch[aria-checked=true]{background:var(--dsw-alias-state-business-primary)}
.kode-fast-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-base);box-shadow:0 1px 3px rgb(0 0 0 / 20%);transform:translateX(0);transition:transform 160ms ease}
.kode-fast-switch[aria-checked=true]>.kode-fast-switch-thumb{transform:translateX(16px)}
.kode-fast-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-fast-switch:disabled{opacity:.5;cursor:default}
.kode-default-models{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;gap:12px 16px;align-items:end;padding:12px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.kode-default-models>.kode-field{min-width:0;margin:0}
.kode-default-models>.kode-config-note{grid-column:1/-1;margin:0}
.kode-default-fast{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:40px;font-size:14px}
.kode-default-fast>span{white-space:nowrap}
.kode-agent-rows{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.kode-agent-row{border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);border-radius:var(--dsw-radius-xl);padding:12px 14px;display:flex;flex-direction:column;gap:12px}
.kode-agent-row-head{display:flex;align-items:center;gap:10px;min-width:0}
.kode-agent-option-row{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-left:38px;padding:8px 0 2px;border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-agent-option-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-agent-option-copy>strong{font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-agent-option-copy>.kode-config-note{margin:0;line-height:18px}
.kode-agent-edit{margin-left:auto;flex-shrink:0}
.kode-agent-model-editor{min-width:0}
.kode-agent-model-editor .kode-default-models{background:var(--dsw-alias-bg-module-platform)}
.kode-agent-add{width:100%;gap:6px}
.kode-agent-editor{border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);padding:14px 16px;min-width:0}
.kode-agent-editor .kode-field{gap:6px;margin-bottom:14px}
.kode-agent-editor .kode-field>span{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-shared-composer .kode-field{margin-bottom:12px}
.kode-service-connected-icon{flex:none;color:var(--dsw-alias-state-success-primary)}
.kode-mobile-pairing,.kode-host-service{display:flex;flex-direction:column;gap:12px;padding:16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.kode-mobile-pairing>.kode-settings-group-title,.kode-mobile-pairing>.kode-config-note,.kode-host-service>.kode-settings-group-title{margin:0}
.kode-mobile-pairing-form{display:flex;flex-direction:column;gap:12px}
.kode-mobile-pairing-form .kode-field{margin:0}
.kode-mobile-pairing-actions{display:flex;align-items:center;justify-content:flex-end;gap:12px}
.kode-mobile-pairing-actions>.kode-service-status{margin:0 auto 0 0}
.kode-mobile-pairing-actions>button{width:auto;min-width:160px}
.kode-pairing-result{display:flex;flex-direction:column;gap:16px;margin:4px 0 0;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2)}
.kode-pairing-result>.kode-field,.kode-pairing-result>.kode-config-note{margin:0}
.kode-pairing-qr{display:flex;flex-direction:column;align-items:center;gap:12px;margin:0;text-align:center}
.kode-pairing-qr img{display:block;width:280px;max-width:100%;height:auto;aspect-ratio:1;image-rendering:pixelated}
.kode-pairing-qr figcaption{margin:0}
.kode-integration-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-integration-row>span{display:grid;gap:6px;min-width:0}
.kode-integration-row .kode-config-note{margin:0}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]::before{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;corner-shape:round;background:#fff;box-shadow:0 1px 2px rgb(0 0 0/.25);transition:transform 160ms ease}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]:checked{background:var(--dsw-alias-state-business-primary);border-color:transparent}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]:checked::before{transform:translateX(16px)}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]:disabled{opacity:.45;cursor:default}
.kode-field input::placeholder{color:var(--dsw-alias-label-caption)}
.kode-config-note{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;margin:0 0 16px}
.kode-saved{margin-right:auto;color:var(--dsw-alias-label-secondary);font-size:13px}
.kode-field-select:hover{border-color:var(--dsw-alias-border-l1)}
.kode-delete{color:var(--dsw-alias-state-error-primary);margin-right:auto}
.kode-source-summary{display:flex;align-items:center;gap:10px;flex:1 1 220px;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.kode-source-summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:4px}
.kode-source-avatar{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:44px;height:44px;overflow:hidden;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-source-avatar-fallback{font-size:16px;font-weight:600}
.kode-source-avatar img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover}
.kode-source-copy{display:flex;flex:1;flex-direction:column;min-width:0}
.kode-hub-sources-card .kode-source-avatar{width:32px;height:32px;border-radius:var(--dsw-radius-md)}
.kode-hub-sources-card .kode-source-avatar-fallback{font-size:14px}
.kode-source-description{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-source-meta{margin-top:2px;color:var(--dsw-alias-label-tertiary)}
.kode-source-dialog>:has(.kode-source-preview){min-height:0;overflow:hidden}
.kode-source-dialog :has(>.kode-source-preview){min-height:0;overflow-y:auto;overscroll-behavior:contain}
.kode-source-preview{display:flex;flex-direction:column;gap:16px;min-width:0}
.kode-source-preview-detail{display:flex;flex-direction:column;gap:16px;min-width:0}
.kode-source-undeclared{margin:0}
@media(min-width:900px){.kode-source-preview[data-layout=split]{display:grid;grid-template-columns:minmax(240px,300px) minmax(0,1fr);gap:24px;align-items:start}.kode-source-preview[data-layout=split]>.kode-package-inventory{position:sticky;top:0}.kode-source-preview[data-layout=split] .kode-package-list{grid-template-columns:minmax(0,1fr)}}
.kode-source-preview-header{display:flex;align-items:center;gap:12px;min-width:0}
.kode-source-preview-header>div{min-width:0}
.kode-source-preview-header strong{font-size:15px;font-weight:600}
.kode-source-preview-header p{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-source-preview-section>h3,.kode-mcp-head>h3{display:flex;align-items:center;gap:8px;margin:0 0 8px;font-size:14px;font-weight:600;line-height:20px}
.kode-source-preview-section>h3>span,.kode-mcp-head>h3>span{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500}
.kode-source-preview-list{margin:0;padding:0 12px;list-style:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill)}
.kode-source-preview-list>li{padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.kode-source-preview-list>li:last-child{border-bottom:0}
.kode-source-preview-list strong{font-size:13px;font-weight:500;line-height:20px;overflow-wrap:anywhere}
.kode-source-sync-list strong{display:flex;align-items:center;gap:6px}
.kode-source-sync-icon{flex:none;color:var(--dsw-alias-state-success-primary)}
.kode-source-sync-icon.is-pending{color:var(--dsw-alias-label-tertiary)}
.kode-source-preview-list p{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-package-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:8px;margin:0;padding:0;list-style:none}
.kode-package-inventory{min-height:0}
.kode-package-item{display:flex;align-items:center;gap:12px;min-width:0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill)}
.kode-package-item[data-selected=true]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-settings-card-fill))}
.kode-package-select{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.kode-package-select>strong{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 6px;font-size:13px;font-weight:600;line-height:20px;overflow-wrap:anywhere}
.kode-package-select>span{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.kode-package-select:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:3px}
.kode-package-toggle{display:flex;align-items:center;gap:8px;flex:none;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-package-sync-note{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin-bottom:10px}.kode-package-sync-note>.kode-config-note{flex:1 1 280px;margin:0}
.kode-mcp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}.kode-mcp-head>h3{margin:0}
.kode-mcp-bulk-result{margin:0 0 8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}.kode-mcp-bulk-result[data-failed=true]{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.kode-mcp-agents{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.kode-source-target-option.kode-mcp-agent{min-height:28px;padding:3px 10px;font-size:12px;line-height:18px;cursor:default}
.kode-mcp-agent-action{color:var(--dsw-alias-label-secondary)}
span.kode-mcp-agent:hover{background:transparent}span.kode-mcp-agent:active{transform:none}
.kode-mcp-agent[data-status=ok]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}.kode-mcp-agent[data-status=ok]>svg{color:var(--dsw-alias-state-success-primary)}
button.kode-mcp-agent{cursor:pointer}button.kode-mcp-agent[data-status=login]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 55%,transparent)}button.kode-mcp-agent[data-status=login]>svg{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
button.kode-mcp-agent[data-status=login] .kode-mcp-agent-action{color:var(--dsw-alias-state-warn-primary,#f59e0b);font-weight:500}
button.kode-mcp-agent[data-status=login][data-failed=true],.kode-mcp-agent[data-status=read-failed]{border-color:var(--dsw-alias-state-error-primary)}button.kode-mcp-agent[data-status=login][data-failed=true]>svg,button.kode-mcp-agent[data-status=login][data-failed=true] .kode-mcp-agent-action,.kode-mcp-agent[data-status=read-failed]>svg,.kode-mcp-agent[data-status=read-failed] .kode-mcp-agent-action{color:var(--dsw-alias-state-error-primary)}
.kode-mcp-agent[data-status=not-required]{color:var(--dsw-alias-label-secondary)}
.kode-mcp-agent[data-status=manual]>svg,.kode-mcp-agent[data-status=manual] .kode-mcp-agent-action{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.kode-mcp-agent:is([data-status=unknown],[data-status=unreported],[data-status=reading]){border-style:dashed;color:var(--dsw-alias-label-secondary)}
.kode-mcp-status-detail{display:block;margin:6px 0 0}
.kode-mcp-item-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px;min-width:0}
.kode-mcp-item-head>span{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}
.kode-mcp-status-detail{flex:1 1 160px;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-mcp-status-detail[data-failed=true]{color:var(--dsw-alias-state-error-primary)}
.kode-source-about dl{margin:0}
.kode-source-about dl>div{display:grid;grid-template-columns:110px minmax(0,1fr);gap:12px;padding:9px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.kode-source-about dl>div:last-child{border-bottom:0}
.kode-source-about dt{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}
.kode-source-about dd{margin:0;font-size:13px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-source-actions>button{width:auto;min-width:0}
/* Same tokens as dsh's plugin manager uninstall button (outline + .danger): red label, red outline, red-tinted hover. */
.kode-source-remove{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary);--dsw-alias-button-primary-hover:var(--dsw-alias-state-error-primary)}
.kode-delete:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.kode-avatar-editor{display:flex;flex-direction:column;gap:12px;padding:8px 0}
.kode-avatar-content{display:flex;flex-direction:column;gap:12px}
.kode-avatar-content>*{flex-shrink:0}
.kode-avatar-content>.kode-config-note{margin:0}
.kode-avatar-grid{display:grid;overflow:auto;padding:4px;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));max-height:min(240px,28vh);gap:8px}
.kode-avatar-choice{display:flex;flex-direction:column;align-items:center;min-width:0;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;gap:8px;padding:10px 6px}
.kode-avatar-caption{display:flex;align-items:center;justify-content:center;gap:4px;max-width:100%;min-width:0;font-size:12px;line-height:16px;white-space:nowrap}
.kode-avatar-caption>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.kode-avatar-caption>svg{flex:none;color:var(--dsw-alias-label-secondary)}
.kode-avatar-preview{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary);font-size:12px;min-height:112px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);overflow:hidden;flex:none}
.kode-avatar-preview[data-has-background=true]{display:block;min-height:0}
.kode-avatar-preview>img,.kode-avatar-preview>video{display:block;width:100%;height:auto;object-fit:contain}
.kode-avatar-preview-identity{display:flex;align-items:center;gap:12px;color:var(--dsw-alias-label-primary);font-size:14px;min-width:0}
.kode-avatar-preview-identity>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-avatar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kode-avatar-actions>button:last-child{margin-left:auto}
.kode-background-controls{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.kode-background-mode{display:inline-flex;gap:2px;padding:3px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}
.kode-background-mode>button{min-width:48px;min-height:28px;padding:2px 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.kode-background-mode>button[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:600}
.kode-background-mode>button:not(:disabled):hover{color:var(--dsw-alias-label-primary)}
.kode-background-mode>button:disabled{opacity:.45;cursor:default}
.kode-background-filename{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-avatar-preview-name{display:flex;align-items:center;gap:6px;min-width:0}
.kode-avatar-preview-name>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-avatar-name-edit{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:32px;min-height:32px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-avatar-name-edit:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-avatar-name-edit:focus-visible{outline:2px solid var(--dsw-focus-ring-color)}
.kode-avatar-rename{display:flex;align-items:center;flex:1;min-width:0;gap:4px}
.kode-avatar-rename input{min-width:0;width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.kode-avatar-rename input:focus-visible{outline:2px solid var(--dsw-focus-ring-color)}
.kode-avatar-rename button{flex:none}
.kode-personalization{height:100%;min-height:0;box-sizing:border-box;overflow:hidden}
.kode-personalization-session{display:flex;align-items:baseline;gap:8px;min-width:0;padding:0 2px}
.kode-personalization-session-label{flex:none;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-personalization-session strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}
.kode-personalization>.kode-config-note{margin:0}
.kode-personalization>.kode-avatar-editor{flex:1;min-height:0;padding-bottom:0}
.kode-personalization .kode-avatar-content{flex:1;min-height:0;overflow-y:auto;padding:0 4px 4px 0}
.kode-personalization .kode-avatar-footer{position:static;flex:none}
.kode-personalization .kode-avatar-grid{max-height:min(320px,32vh)}
.kode-settings-main .kode-settings-page{max-width:960px;margin:0 auto;padding-bottom:0}
.kode-settings-brand-meta{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-settings-page .kode-settings-brand h2{margin:0;font-size:16px;font-weight:600;line-height:24px}
.kode-settings-scope{display:block;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill)}
.kode-settings-scope .kode-field{margin:0;width:100%;max-width:none;min-width:0}
.kode-settings-brand-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);overflow:hidden}
.kode-settings-brand-avatar>img{display:block;width:100%;height:100%;object-fit:cover}
.kode-settings-layout{display:block;margin-top:16px}
.kode-settings-nav{position:static;display:flex;flex-direction:row;flex-wrap:wrap;gap:4px;min-width:0;margin:0 0 16px;padding:0}
.kode-settings-nav button{min-height:32px;padding:6px 10px;text-align:center;font:inherit;font-size:13px;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid transparent;border-radius:var(--dsw-radius-md);cursor:pointer;white-space:nowrap}
.kode-settings-nav button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-settings-nav button[aria-current=page]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-settings-card-fill);border-color:var(--dsw-alias-border-l2);font-weight:500}
.kode-settings-nav button:focus-visible,.kode-settings-section:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:3px}
.kode-settings-section{display:flex;flex-direction:column;gap:12px;min-width:0;padding:0;margin:0}
.kode-settings-section .kode-agent-settings>.kode-field:first-child{margin-bottom:0}
.kode-settings-group{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0;box-sizing:border-box}
.kode-settings-group>.kode-integration-row:last-of-type{border-bottom:0}
.kode-settings-group+.kode-settings-group{margin-top:16px;padding-top:24px;border-top:1px solid var(--dsw-alias-border-l2)}
.kode-settings-group>h3,.kode-settings-section>h3{font-size:15px;font-weight:600;margin:0 0 4px}
.kode-settings-page .kode-personalization{height:auto;overflow:visible}
.kode-settings-page .kode-personalization .kode-avatar-editor{flex:none}
.kode-settings-page .kode-avatar-footer{background:transparent}
.kode-settings-page .kode-integration-row{padding:12px 0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);gap:24px}
.kode-settings-page .kode-integration-row strong{font-size:14px;font-weight:500;line-height:22px}
.kode-settings-page .kode-settings-group+.kode-settings-group{margin-top:0;padding-top:0;border-top:0}
.kode-settings-page .kode-settings-card{display:flex;flex-direction:column;min-width:0;padding:0 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.kode-settings-page .kode-settings-card-padded,.kode-settings-page .kode-settings-card:is(.kode-host-service,.kode-mobile-pairing){padding:16px}
.kode-settings-page .kode-settings-card.kode-bot-template-card{padding:0}
.kode-settings-page .kode-settings-card>.kode-settings-scope{padding:0;border:0;background:transparent}
.kode-settings-card>.kode-integration-row{padding:14px 0;border:0}
.kode-settings-card>.kode-integration-row+.kode-integration-row{border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-settings-card>.kode-config-note{margin:0 0 14px}
.kode-settings-card>.kode-config-note:only-child{margin:14px 0}
.kode-messaging-settings>.kode-integration-row{border:0}
.kode-session-naming{display:grid;gap:8px;padding:0 0 14px;min-width:0}
.kode-session-naming>.kode-field,.kode-session-naming .kode-config-note{margin:0}
.kode-session-naming textarea{resize:vertical}
.kode-settings-page .kode-settings-select-row{flex-wrap:wrap;gap:10px 20px}
.kode-settings-select-row>span{flex:1 1 180px}
.kode-settings-row-control{flex:0 1 220px;min-width:0;max-width:100%}
.kode-settings-row-control .kode-field{min-width:0;max-width:100%;margin:0}
.kode-settings-card:is(.kode-agent-list-card,.kode-hub-sources-card,.kode-ssh-hosts-card)>.kode-agent-rows{gap:0}
.kode-settings-card:is(.kode-agent-list-card,.kode-hub-sources-card,.kode-ssh-hosts-card)>.kode-agent-rows>.kode-agent-row+.kode-agent-row{border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-settings-card>.kode-personalization{height:auto;overflow:visible}
.kode-handoff-body .kode-field{margin-bottom:12px}
.kode-handoff-mode{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}
.kode-handoff-mode .kode-config-note{margin:0}
.kode-handoff-mode .kode-segmented>button[aria-pressed=true]{background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.2)}
.kode-handoff-mode .kode-segmented>button:disabled{opacity:.55;cursor:default}
.kode-handoff-pending{display:grid;gap:6px;margin-bottom:12px}
.kode-handoff-pending-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.kode-handoff-model{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:0 12px}.kode-handoff-model>.kode-field:only-child{grid-column:1/-1}
@media(max-width:480px){.kode-handoff-model{grid-template-columns:minmax(0,1fr)}}
.kode-handoff-body>.kode-config-note{margin:0}
.kode-settings-main{height:100%;min-height:0;overflow:auto;scrollbar-gutter:stable;box-sizing:border-box;padding:24px clamp(16px,4vw,48px) 32px;width:100%;min-width:0}
.kode-settings-page .kode-settings-section .kode-agent-settings{width:100%;max-width:none;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-agent-rows,.kode-settings-page .kode-agent-row{width:100%;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-agent-editor{gap:12px;padding:14px;width:100%;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-source-summary,.kode-settings-page .kode-source-copy{min-width:0}
.kode-settings-page .kode-personalization .kode-avatar-content{flex:none;overflow:visible;width:100%;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-personalization .kode-avatar-grid{max-height:320px;width:100%;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-personalization .kode-avatar-preview{width:100%;min-width:0;box-sizing:border-box}
.kode-settings-page .kode-personalization .kode-avatar-preview>img,.kode-settings-page .kode-personalization .kode-avatar-preview>video{max-width:100%}
.kode-agent-version-identity{flex:1 1 120px;min-width:0;display:flex;flex-direction:column;gap:4px}
.kode-delegation-row{display:flex;flex-direction:column;gap:6px;min-width:0}
.kode-delegation-header-row{justify-content:space-between;flex-wrap:wrap;row-gap:6px;width:100%}
.kode-delegation-title-group{display:flex;align-items:center;gap:8px;flex:1 1 180px;min-width:0}
.kode-delegation-title-group>.kode-agent-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-delegation-avatar--inline{line-height:0}
.kode-delegation-avatar-pill{flex:none;padding:1px 7px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;white-space:nowrap}
.kode-delegation-identity{flex:0 0 auto;width:100%;display:flex;flex-direction:column;align-items:flex-start;gap:5px;min-width:0;overflow-wrap:anywhere}
.kode-delegation-identity>.kode-config-note{margin:0}
.kode-delegation-identity .kode-agent-version-line{row-gap:4px}
.kode-delegation-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none}
.kode-delegation-editor-preview{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-delegation-editor-preview-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.kode-delegation-editor-preview-copy>strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-delegation-editor-preview-copy>.kode-config-note{margin:0}
.kode-agent-version-line{display:flex;flex-wrap:wrap;gap:2px 8px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.kode-agent-row-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-inline-start:auto;justify-content:flex-end}
.kode-agent-row-actions>button{flex:0 0 auto;inline-size:auto;min-inline-size:72px;max-inline-size:100%;white-space:nowrap}
.kode-source-editor{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 16px;align-items:start}
.kode-source-editor>.kode-field{min-width:0;margin:0}
.kode-source-editor>.kode-field input{box-sizing:border-box;width:100%;min-width:0}
.kode-source-field-location,.kode-source-field-subdir{grid-column:1/-1}
.kode-source-target-picker{grid-column:1/-1;min-width:0;margin:0;padding:0;border:0}
.kode-source-target-picker>legend{margin-bottom:8px;padding:0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.kode-source-target-options{display:flex;flex-wrap:wrap;gap:8px}
.kode-source-target-option{display:inline-flex;align-items:center;gap:6px;min-height:32px;max-width:100%;padding:4px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:start;overflow-wrap:anywhere;cursor:pointer}
.kode-source-target-option>svg{flex:none;color:var(--dsw-alias-label-secondary)}
.kode-source-target-option:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-source-target-option[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.kode-source-target-option[aria-pressed=true]>svg{color:var(--dsw-alias-state-business-primary)}
.kode-source-target-option:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.kode-source-target-option:disabled{opacity:.6;cursor:default}
.kode-source-target-picker .kode-config-note{margin:8px 0 0}
.kode-source-editor-actions>button{width:auto;min-width:88px}
.kode-settings-page{gap:0;padding-bottom:16px;max-width:720px;width:100%;min-height:0;--kode-settings-hairline:.5px solid var(--dsw-alias-border-l2)}
.kode-settings-page.kode-settings-flat{max-width:none;width:100%;min-width:0;padding:8px 0 16px;box-sizing:border-box}
.kode-settings-section-title{margin:0 0 -4px;font-size:18px;font-weight:500;line-height:28px;color:var(--dsw-alias-label-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-settings-page>header.kode-settings-brand{display:flex;align-items:center;gap:12px;margin:0;padding:0 0 4px}
.kode-settings-page .kode-settings-layout{margin-top:20px}
.kode-settings-page .kode-settings-nav{display:inline-flex;flex-wrap:nowrap;gap:2px;max-width:100%;box-sizing:border-box;margin:0 0 24px;padding:3px;overflow-x:auto;scrollbar-width:none;border:var(--kode-settings-hairline);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}
.kode-settings-page .kode-settings-nav::-webkit-scrollbar{display:none}
.kode-settings-page .kode-settings-nav button{flex:none;min-width:0;max-width:24ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-height:30px;padding:4px 12px;border:0;border-radius:var(--dsw-radius-sm);font-size:13px;line-height:20px;transition:background-color 120ms ease,color 120ms ease}
.kode-settings-page .kode-settings-nav button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-settings-page .kode-settings-nav button[aria-current=page]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2);font-weight:500}
.kode-settings-page .kode-settings-nav button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-settings-page .kode-settings-section:focus-visible{outline:none}
.kode-settings-page .kode-settings-section{display:flex;flex-direction:column;width:100%;gap:28px}
.kode-settings-general{display:flex;flex-direction:column;gap:28px}
.kode-settings-page .kode-settings-group{gap:8px}
.kode-settings-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.kode-settings-group-head-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-settings-group-head-action{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto}
.kode-settings-page .kode-settings-group>.kode-settings-group-title,.kode-settings-page .kode-settings-group-title{margin:0;font-size:14px;font-weight:600;line-height:22px}
.kode-settings-page .kode-settings-group-note{margin:0;color:var(--dsw-alias-label-secondary)}
.kode-hub-embedded{display:flex;flex-direction:column;gap:8px;min-width:0}
.kode-settings-subhead{display:flex;align-items:center;gap:8px;margin-top:4px;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-settings-page .kode-settings-group>.kode-config-note{margin:-4px 0 4px;color:var(--dsw-alias-label-secondary)}
.kode-settings-page .kode-config-note{font-size:12px;font-weight:400;line-height:18px}
.kode-settings-page .kode-integration-row>span{gap:2px}
.kode-settings-page .kode-settings-card>.kode-integration-row+.kode-integration-row{border-color:var(--dsw-alias-border-l2)}
.kode-settings-page .kode-settings-card:has(>.kode-settings-scope),.kode-settings-page .kode-settings-card.kode-settings-scope{padding:0;border:0;background:transparent}
.kode-field{display:grid;grid-template-columns:minmax(0,1fr);min-width:0;max-width:100%;margin-bottom:18px;color:var(--dsw-alias-label-primary);gap:6px;font-size:13px;line-height:20px}
.kode-field>:is([class$="_root"],[class*="Menu_root"]){display:block;min-width:0;max-width:100%;width:100%}
.kode-field input,.kode-field select{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);font:inherit;font-size:14px;line-height:20px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);min-height:36px;padding:7px 12px;transition:border-color 120ms ease}
.kode-bot-workspaces-field{box-sizing:border-box;min-width:0;max-width:100%;grid-template-columns:minmax(0,1fr);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);padding:12px;margin:0 0 18px;gap:8px}
.kode-bot-workspaces-header,.kode-bot-workspaces-title{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.kode-bot-workspaces-header{justify-content:space-between}
.kode-bot-workspaces-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:4px;margin-inline-start:auto}
.kode-bot-workspaces-title>strong{font-weight:600}
.kode-bot-workspace-group-title { padding: 6px 8px; font-size: 12px; font-weight: 600; }
.kode-bot-workspace-missing { opacity: .7; font-size: 11px; }
.kode-bot-workspaces-toolbar select { width: auto; flex: 0 0 auto; }

.kode-bot-workspaces-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-bot-workspaces-toolbar input[type="search"]{flex:1 1 120px;min-height:30px;padding:4px 8px;font-size:12px}
.kode-bot-workspaces-clear,.kode-bot-workspaces-count{flex:none;border-radius:var(--dsw-radius-sm);padding:2px 6px;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-bot-workspaces-clear{background:transparent;border:1px solid var(--dsw-alias-border-l2);cursor:pointer}
.kode-bot-workspaces-clear:disabled{cursor:default;opacity:.6}
.kode-bot-workspaces-count{background:var(--dsw-alias-interactive-bg-hover)}
.kode-bot-workspaces-path{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;padding:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}
.kode-bot-workspaces-path input[type="text"]{flex:1 1 120px;min-height:30px;padding:4px 8px;font-size:12px}
.kode-bot-workspaces-path button{flex:none}
.kode-bot-workspaces-list{display:block;max-height:220px;overflow-y:auto;box-sizing:border-box;padding:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base)}
.kode-bot-workspace-group{display:grid;grid-template-columns:minmax(0,1fr);gap:3px}
.kode-bot-workspace-group+.kode-bot-workspace-group{margin-top:6px}
.kode-bot-workspace-option{display:flex;align-items:center;min-width:0;gap:8px;padding:4px 7px;border:1px solid transparent;border-radius:var(--dsw-radius-sm);cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.kode-bot-workspace-option[data-disabled="false"]:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-bot-workspace-option[data-selected="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}
.kode-bot-workspace-option[data-disabled="true"]{opacity:.55;cursor:default}
.kode-bot-workspace-option input[type="checkbox"]{appearance:auto;width:15px;height:15px;min-height:0;padding:0;flex:none;margin:0;accent-color:var(--dsw-alias-state-business-primary);cursor:inherit}
.kode-bot-workspace-icon{display:flex;flex:none;color:var(--dsw-alias-label-secondary)}
.kode-bot-workspace-text{display:grid;flex:1;min-width:0;line-height:16px}
.kode-bot-workspace-text>strong,.kode-bot-workspace-text>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bot-workspace-text>strong{font-weight:600}
.kode-bot-workspace-text>span,.kode-bot-workspaces-note{font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-bot-workspaces-note{margin:0;padding:2px 6px}
.kode-field-select{box-sizing:border-box;width:100%;min-width:0;max-width:100%;overflow:hidden;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);font:inherit;font-size:14px;line-height:20px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;min-height:36px;padding:7px 12px;text-align:left;transition:border-color 120ms ease}
.kode-field-select>span{min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-field textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);font:inherit;font-size:14px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:8px 12px;line-height:20px}
.kode-field :focus-visible,.kode-field-select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-field-select:disabled{opacity:.5;cursor:default}
:is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]{appearance:none;-webkit-appearance:none;flex:none;position:relative;box-sizing:border-box;width:36px;min-width:36px;height:20px;min-height:20px;margin:0;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);cursor:pointer;transition:background-color 160ms ease}
.kode-settings-card:is(.kode-agent-list-card,.kode-hub-sources-card,.kode-ssh-hosts-card)>.kode-agent-rows>.kode-agent-row{border:0;border-radius:0;background:transparent;padding:12px 0}
.kode-ssh-hosts-card .kode-agent-row>.kode-secondary{padding-left:30px}
.kode-ssh-hosts-card>.kode-agent-add,.kode-hub-sources-card>.kode-agent-add{margin-top:8px}
.kode-settings-footer{display:flex;align-items:center;justify-content:flex-end;margin-top:14px;gap:8px}
.kode-session-naming-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:8px}
.kode-source-editor-actions{grid-column:1/-1;display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2);gap:8px}
:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog){max-height:calc(100dvh - 48px)}
:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog)>:first-child{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog)>:first-child>:last-child:not(:first-child){min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding-bottom:2px}
:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog,.kode-source-dialog,.kode-avatar-dialog)>:last-child:not(:first-child){flex:none;flex-wrap:wrap}
.kode-project-dialog .kode-field{margin-bottom:14px}
.kode-project-dialog .kode-disclosure{margin:4px 0 0}
.kode-avatar-footer{position:sticky;bottom:0;z-index:1;display:flex;justify-content:flex-end;gap:8px;padding:12px 0 4px;background:var(--dsw-alias-bg-layer-2);border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-service-recovery{display:grid;gap:8px;min-width:0}
.kode-service-row{display:flex;align-items:center;gap:12px 16px;min-width:0}
.kode-service-row-main{flex:1 1 auto;min-width:0;display:grid;gap:4px}
.kode-service-row-main>.kode-service-status,.kode-service-progress{margin:0}
.kode-service-hint{margin:0;max-width:56ch}
.kode-service-recovery-actions{display:flex;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-left:auto}
.kode-service-status{display:flex;align-items:center;gap:6px;margin:0;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary)}
.kode-service-status>svg{flex:none}
.kode-service-status[data-state=error]>svg,.kode-service-error-icon{color:var(--dsw-alias-state-error-primary)}
.kode-service-status[data-state=checking]>svg{color:var(--dsw-alias-label-tertiary)}
.kode-spin{animation:kode-loading-spin 850ms linear infinite}
.kode-session-naming-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-session-naming-head>button{margin-left:auto}
.kode-session-naming-title{display:inline-flex;align-items:center;gap:8px;min-width:0}
.kode-session-naming-title>strong{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}

.kode-session-naming-rule{margin:0;max-height:180px;overflow:auto;overscroll-behavior:contain;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform);font:12px/18px var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-session-naming-rule:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.kode-session-naming[data-editing]>.kode-field>.kode-session-naming-title{margin-bottom:2px}
.kode-session-naming[data-editing] textarea{font:12px/18px var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace)}
.kode-session-naming-reset{margin-right:auto}
.kode-general-notifications{display:flex;flex-direction:column;min-width:0}
.kode-general-notifications:focus{outline:none}
.kode-general-notifications:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:4px;border-radius:var(--dsw-radius-md)}
.kode-general-notifications>.kode-integration-row{padding:16px 0;border-bottom:0;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);gap:24px}
.kode-general-notifications>.kode-integration-row+.kode-integration-row{border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-general-notifications>.kode-integration-row>span{gap:4px}
.kode-general-notifications>.kode-integration-row:not(.kode-notification-permission) strong{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px 6px;font-size:14px;font-weight:400;line-height:20px;color:var(--dsw-alias-label-primary)}
.kode-settings-page .kode-notification-permission,.kode-general-notifications>.kode-notification-permission{align-items:center;flex-wrap:wrap;gap:8px 20px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-general-notifications .kode-config-note{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-secondary);margin:0}
.kode-general-notifications-error{padding:0 0 12px}
.kode-general-notifications-error>.kode-error{margin:0}
.kode-notification-state{flex:1 1 260px;min-width:0;display:grid;gap:4px}
.kode-notification-state>strong{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}
.kode-notification-state>strong>svg{flex:none;color:var(--dsw-alias-label-tertiary)}
.kode-notification-permission[data-tone=on] .kode-notification-state>strong>svg,.kode-notification-permission[data-tone=system] .kode-notification-state>strong>svg{color:var(--dsw-alias-state-success-primary)}
.kode-notification-permission[data-tone=error] .kode-notification-state>strong>svg{color:var(--dsw-alias-state-error-primary)}
.kode-notification-actions{display:flex;flex:none;flex-wrap:wrap;gap:8px;margin-left:auto}
.kode-agent-update-status{display:flex;align-items:flex-start;gap:6px;margin:6px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-agent-update-status>svg{flex:none;margin-top:2px}
.kode-agent-update-status[data-phase=updated]>svg{color:var(--dsw-alias-state-success-primary)}
.kode-agent-update-status[data-phase=failed]{color:var(--dsw-alias-state-error-primary)}
:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog,.kode-source-dialog,.kode-avatar-dialog){width:fit-content;min-width:min(var(--kode-dialog-min),100%);max-width:min(var(--kode-dialog-max),100%)}
.kode-confirm-dialog{--kode-dialog-min:360px;--kode-dialog-max:440px}
.kode-handoff-dialog{--kode-dialog-min:400px;--kode-dialog-max:520px}
.kode-project-dialog{--kode-dialog-min:440px;--kode-dialog-max:560px}
.kode-subagent-dialog{--kode-dialog-min:480px;--kode-dialog-max:760px}
.kode-source-dialog{--kode-dialog-min:480px;--kode-dialog-max:960px;max-height:min(720px,calc(100dvh - 64px))}
.kode-source-dialog.kode-source-dialog{width:min(960px,calc(100vw - 48px))}
.kode-avatar-dialog{--kode-dialog-min:560px;--kode-dialog-max:720px;max-height:calc(100dvh - 48px)}
.kode-cli-access-dialog{--kode-dialog-min:440px;--kode-dialog-max:560px;width:fit-content;min-width:min(var(--kode-dialog-min),100%);max-width:min(var(--kode-dialog-max),100%);max-height:calc(100dvh - 48px)}
.kode-cli-access-dialog>:first-child{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.kode-cli-access-dialog>:first-child>:last-child:not(:first-child){min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding-bottom:2px}
.kode-cli-access-dialog>:last-child:not(:first-child){flex:none;flex-wrap:wrap}
.kode-agy-mcp-dialog{width:min(840px,100%);max-height:100%;overflow-y:auto}
.kode-agy-mcp-terminal{box-sizing:border-box;height:min(416px,52dvh);min-height:130px;background:#14161b;border-radius:8px;padding:8px;overflow:hidden}
.kode-agy-mcp-actions{display:flex;justify-content:flex-end;margin-top:12px}
.kode-cli-access-target{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;align-items:center;gap:12px;margin-bottom:16px}
.kode-cli-access-target>div{display:grid;gap:2px;min-width:0}
.kode-cli-access-target span,.kode-cli-access-target small{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.kode-cli-access-target strong{font-size:13px;line-height:20px;font-weight:500;overflow-wrap:anywhere}
.kode-cli-access-phase{margin:0 0 16px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-cli-access-challenge,.kode-cli-manual{display:grid;gap:10px;padding:16px 0;border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-cli-access-challenge+.kode-cli-code-form,.kode-cli-code-form+.kode-cli-manual{padding-top:16px;border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-cli-device-code{display:flex;align-items:center;justify-content:space-between;gap:16px}
.kode-cli-device-code>span{font-size:13px;color:var(--dsw-alias-label-secondary)}
.kode-cli-device-code>code{font:600 22px/30px var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);letter-spacing:.06em;color:var(--dsw-alias-label-primary)}
.kode-cli-access-url{max-height:96px;overflow:auto;margin:0;font:12px/18px var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;user-select:text}
.kode-cli-code-form{display:grid;gap:10px}
.kode-cli-code-form .kode-field,.kode-cli-code-form .kode-config-note{margin:0}
.kode-cli-code-form input{letter-spacing:.08em}
.kode-cli-code-actions{display:flex;justify-content:flex-end}
.kode-cli-manual>strong{font-size:13px;line-height:20px;font-weight:500}
.kode-cli-manual>.kode-config-note{margin:0}
.kode-cli-command{display:flex;align-items:flex-start;gap:10px}
.kode-cli-command>code{flex:1;min-width:0;padding:8px 10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font:12px/18px var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
@media(max-width:600px){.kode-cli-access-dialog{width:100%;min-width:0}.kode-cli-access-target{grid-template-columns:minmax(0,1fr) auto}.kode-cli-access-target>div:nth-child(2){grid-column:1}.kode-cli-access-target>.kode-settings-tag{grid-column:2;grid-row:1}.kode-cli-command{flex-direction:column}.kode-cli-device-code>code{font-size:19px}}
@media(min-width:1440px){.kode-subagent-dialog{--kode-dialog-max:960px}.kode-source-dialog{--kode-dialog-max:1120px;max-height:min(800px,calc(100dvh - 64px))}.kode-source-dialog.kode-source-dialog{width:1120px}}
@media(max-width:600px){.kode-source-dialog.kode-source-dialog{width:100%}:is(.kode-project-dialog,.kode-handoff-dialog,.kode-subagent-dialog,.kode-confirm-dialog,.kode-source-dialog,.kode-avatar-dialog){width:100%;min-width:0}.kode-service-row{flex-direction:column;align-items:stretch}.kode-service-recovery-actions{margin-left:0;justify-content:stretch}.kode-service-recovery-actions>button,.kode-notification-actions>button{flex:1}.kode-notification-actions{margin-left:0;width:100%}.kode-session-naming-actions>button{flex:1 1 auto}.kode-session-naming-reset{margin-right:0}}
@media(prefers-reduced-motion:reduce){.kode-spin{animation:none}}
.kode-skeleton,.kode-skeleton-row,.kode-skeleton-block,.kode-skeleton-text{--kode-skeleton-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent)}
.kode-skeleton-bar{display:block;box-sizing:border-box;width:var(--kode-skeleton-width,60%);min-width:2em;max-width:100%;height:1lh;min-height:1em;background:linear-gradient(var(--kode-skeleton-color,color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent)) 0 0) left center/100% .7em no-repeat;border-radius:4px;pointer-events:none}
.kode-skeleton-text>span{color:transparent;background:var(--kode-skeleton-color,color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent));border-radius:4px;-webkit-box-decoration-break:clone;box-decoration-break:clone;user-select:none}
.kode-skeleton-bar.is-note{font-size:12px;line-height:18px}
.kode-skeleton-copy{display:grid;flex:1 1 auto;min-width:0;gap:2px}
.kode-skeleton-row{pointer-events:none}
.kode-skeleton-control{display:inline-block;flex:none;background:var(--kode-skeleton-color,color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent));pointer-events:none}
.kode-skeleton-control[data-control=switch]{box-sizing:border-box;width:36px;height:20px;border-radius:999px}
.kode-skeleton-control[data-control=button]{width:64px;height:28px;border-radius:var(--dsw-radius-sm,6px)}
.kode-skeleton-avatar{display:block;flex:none;box-sizing:border-box;width:100%;height:100%;min-width:24px;min-height:24px;border-radius:50%;corner-shape:round;background:var(--kode-skeleton-color,color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent))}
.kode-account-avatar.kode-skeleton-avatar{background:var(--kode-skeleton-color,color-mix(in srgb,var(--dsw-alias-label-tertiary) 22%,transparent))}
.kode-skeleton-avatar[data-size="24"]{width:24px;height:24px}
.kode-skeleton-avatar[data-size="32"]{width:32px;height:32px}
.kode-skeleton-avatar[data-size="36"]{width:36px;height:36px}
.kode-skeleton-avatar[data-size="48"]{width:48px;height:48px}
.kode-skeleton-block{display:block;min-height:3lh;pointer-events:none}
.kode-avatar-choice.kode-skeleton{cursor:default}
input[data-pending],[data-pending]>input{opacity:.55}
.kode-skill-results[aria-busy=true]{opacity:.6;transition:opacity .15s}
.kode-loading-overlay{position:relative}
.kode-loading-cover{position:absolute;inset:-4px;display:flex;align-items:center;justify-content:center;gap:6px;background:color-mix(in srgb,var(--dsw-alias-bg-base,Canvas) 72%,transparent);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-secondary);font-size:12px;z-index:1}
@keyframes kode-skeleton-pulse{50%{opacity:.55}}
@media(prefers-reduced-motion:no-preference){.kode-skeleton .kode-skeleton-bar,.kode-skeleton-row .kode-skeleton-bar,.kode-skeleton-row .kode-skeleton-control,.kode-skeleton .kode-skeleton-avatar,.kode-skeleton .kode-skeleton-control,.kode-skeleton-block,.kode-skeleton-text>span{animation:kode-skeleton-pulse 1.4s ease-in-out infinite}}
@media(prefers-reduced-motion:reduce){.kode-skeleton *,.kode-skeleton-row *,.kode-skeleton-block,.kode-skeleton-text>span,.kode-skill-results{animation:none;transition:none}}
@media(max-width:600px){.kode-default-models{grid-template-columns:minmax(0,1fr)}.kode-watch-grid{grid-template-columns:minmax(0,1fr)}.kode-default-models>.kode-config-note{grid-column:1}.kode-source-about dl>div{grid-template-columns:1fr;gap:4px}.kode-agent-row-head{flex-wrap:wrap}.kode-agent-option-row{margin-left:0}.kode-agent-editor{padding:12px}.kode-mobile-pairing-actions{align-items:stretch;flex-direction:column}.kode-mobile-pairing-actions>.kode-service-status{margin:0}.kode-mobile-pairing-actions>button{width:100%}.kode-avatar-grid{grid-template-columns:repeat(auto-fill,minmax(76px,1fr))}.kode-settings-row-control{flex:1 1 100%}.kode-source-editor{grid-template-columns:minmax(0,1fr)}.kode-source-editor-actions>button{flex:1;min-width:0}.kode-settings-page .kode-settings-section,.kode-settings-general{gap:24px}.kode-delete{margin-right:0}}
@media(prefers-reduced-motion:reduce){.kode-fast-switch,.kode-fast-switch-thumb{transition:none}.kode-settings-page *,.kode-general-notifications *,.kode-field-select,.kode-field input,:is(.kode-settings-page,.kode-general-notifications) :is(.kode-integration-row,.kode-package-toggle) input[type="checkbox"][role="switch"]::before{transition:none}}
@media(max-width:520px){.kode-agent-row-actions{justify-content:flex-start;margin-inline-start:0}}
@media(max-width:720px){.kode-settings-scope{grid-template-columns:1fr;align-items:start;gap:8px}.kode-settings-layout{display:block;margin-top:16px}.kode-settings-nav{position:static;flex-direction:row;overflow-x:auto;overscroll-behavior-x:contain;padding:0 0 4px;margin:0 0 16px;scrollbar-width:thin}.kode-settings-nav button{flex:0 0 auto;min-height:44px}.kode-settings-page .kode-settings-nav{display:flex;width:100%}.kode-settings-page .kode-settings-nav button{min-height:32px}}
@media(hover:hover){.kode-field input:hover:not(:disabled,:focus),.kode-field textarea:hover:not(:disabled,:focus),.kode-field-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l1)}}
@media(hover:hover) and (prefers-reduced-motion:no-preference){.kode-settings-page .kode-settings-nav button:active,.kode-background-mode>button:active,.kode-avatar-choice:active:not(:disabled),.kode-source-target-option:active:not(:disabled){transform:scale(.97)}.kode-settings-page .kode-settings-nav button,.kode-background-mode>button,.kode-avatar-choice,.kode-source-target-option{transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease,transform 120ms ease}}
@media(pointer:coarse){.kode-settings-page .kode-settings-nav button{min-height:40px}}
[data-slot="settings.launcher"]:has(.kode-account-launcher){flex:1;min-width:0}
.kode-account-launcher{box-sizing:border-box;width:100%;display:flex;align-items:center;gap:1px}
.kode-account-launcher[data-collapsed="false"]{padding:6px 0 0;border-top:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.14))}
.kode-account-launcher:not([data-collapsed="true"])>span{order:0;flex:1 1 auto;min-width:0}
.kode-account-launcher:not([data-collapsed="true"])>.kode-account-quick-actions{order:1;gap:1px}
.kode-account-launcher:not([data-collapsed="true"])>.kode-account-update{order:2;width:24px;height:24px;border-radius:7px}
.kode-dsh-native-host{position:fixed;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none}
.kode-account-trigger{box-sizing:border-box;display:flex;align-items:center;gap:5px;flex:1;min-width:0;width:100%;padding:5px 2px 5px 3px;border:0;border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left;transition:background-color 120ms ease}
.kode-account-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-account-trigger:focus-visible,.kode-account-update:focus-visible,.kode-account-icon-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-account-trigger[data-collapsed="true"]{justify-content:center;flex:none;width:36px;height:36px;min-width:0;padding:0}
.kode-account-trigger[data-collapsed="true"] .kode-account-avatar{width:28px;height:28px;font-size:12px}
.kode-account-quick-actions{display:inline-flex;align-items:center;gap:2px;flex:none}
.kode-account-icon-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;box-sizing:border-box;width:24px;height:24px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
.kode-account-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-account-icon-btn.is-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#1d4ed8) 12%,transparent);color:#1d4ed8}
body[data-ds-dark-theme] .kode-account-icon-btn.is-active{background:rgba(96,165,250,.18);color:#93c5fd}
.kode-account-icon-badge{position:absolute;top:-3px;right:-3px;z-index:2;box-sizing:border-box;min-width:13px;height:13px;padding:0 3px;border-radius:999px;background:#dc2626;color:#ffffff;font-size:9px;font-weight:700;line-height:13px;text-align:center;font-variant-numeric:tabular-nums;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));pointer-events:none}
body[data-ds-dark-theme] .kode-account-icon-badge{background:#ef4444;color:#ffffff}
.kode-account-avatar{position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-module-platform)));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 36%,transparent);color:var(--dsw-alias-label-primary);font-size:11px;font-weight:700;flex:none;overflow:visible}
.kode-account-avatar>img{width:100%;height:100%;border-radius:999px;corner-shape:round;object-fit:cover}
.kode-account-settings{display:flex;flex-direction:column;gap:28px;container-type:inline-size}
.kode-update-panel{--kode-update-status:var(--dsw-alias-label-secondary);--kode-update-warning:var(--dsw-alias-state-warning-primary,#926000)}
body[data-ds-dark-theme] .kode-update-panel{--kode-update-warning:var(--dsw-alias-state-warning-primary,#e8b65a)}
.kode-update-panel:is([data-update-state=available],[data-update-state=busy]){--kode-update-status:var(--dsw-alias-state-business-primary)}
.kode-update-panel[data-update-state=ready]{--kode-update-status:var(--dsw-alias-state-success-primary)}
.kode-update-panel[data-update-state=error]{--kode-update-status:var(--dsw-alias-state-error-primary)}
.kode-update-row .kode-update-icon{flex:none;color:var(--kode-update-status)}
.kode-update-title{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;overflow-wrap:anywhere}
.kode-update-title .kode-settings-tag{font-variant-numeric:tabular-nums}
.kode-update-title .kode-update-capability{color:var(--kode-update-warning)}
.kode-settings-page .kode-update-row .kode-account-actions button{max-width:100%;white-space:normal;overflow-wrap:anywhere}
.kode-settings-card>.kode-update-channel{border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-update-panel .kode-account-error,.kode-update-progress-track,.kode-update-notes{margin:0 0 12px}
.kode-update-panel .kode-update-progress-bar{background:var(--kode-update-status)}
.kode-update-progress-track[data-indeterminate=true]>.kode-update-progress-bar{width:30%;transform:translateX(115%)}
.kode-account-update[data-indeterminate=true]::after{width:30%;transform:translateX(115%)}
.kode-update-notes{font-size:12px;overflow-wrap:anywhere}
.kode-update-notes>summary{cursor:pointer}
.kode-update-notes>div{max-height:200px;overflow:auto;white-space:pre-wrap}
.kode-update-panel :is(button,input,summary):focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
@keyframes kode-update-indeterminate{from{transform:translateX(-100%)}to{transform:translateX(335%)}}
@media(prefers-reduced-motion:no-preference){
  .kode-update-progress-track[data-indeterminate=true]>.kode-update-progress-bar,.kode-account-update[data-indeterminate=true]::after{animation:kode-update-indeterminate 1.3s ease-in-out infinite}
  .kode-update-panel[data-update-state=busy] .kode-update-icon{animation:kode-loading-spin 850ms linear infinite}
}
@media(prefers-reduced-motion:reduce){.kode-update-channel input[role=switch]{transition:none}}
@container(max-width:520px){
  .kode-settings-page .kode-update-row{flex-direction:column;align-items:stretch;gap:10px}
  .kode-update-row>span.kode-account-actions{max-width:100%;justify-content:flex-start}
}
.kode-account-refresh.kode-account-refresh{width:26px;min-width:26px;height:26px;padding:0;justify-content:center}
.kode-integration-row>span.kode-account-row-main{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 auto}
.kode-account-row-copy{display:grid;gap:2px;min-width:0}
.kode-account-row-copy>strong{min-width:0}
.kode-integration-row>span.kode-account-actions{display:inline-flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;flex:none;max-width:60%}
.kode-account-form{display:contents}
.kode-account-input{box-sizing:border-box;height:28px;min-width:0;width:210px;padding:0 10px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.kode-account-input::placeholder{color:var(--dsw-alias-label-caption)}
.kode-account-input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-account-input:disabled{opacity:.6}
.kode-account-relay{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.kode-account-code{width:120px;letter-spacing:.2em}
.kode-account-inline-field{display:flex;align-items:center;gap:8px;min-width:0;max-width:340px}.kode-account-inline-field>.kode-account-input{flex:1;width:auto}
.kode-account-seg{display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-module-platform)}
.kode-account-seg>button{all:unset;cursor:pointer;padding:3px 10px;border-radius:6px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kode-account-seg>button[aria-selected=true]{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.kode-account-seg>button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.kode-account-avatar.kode-account-avatar-lg{width:32px;height:32px;font-size:13px;font-weight:600;flex:none;color:var(--dsw-alias-label-primary);background:color-mix(in srgb,#3d7be0 20%,var(--dsw-alias-bg-layer-1))}
.kode-account-avatar-lg>img{object-position:50% 30%}
.kode-account-device-icon{position:relative;display:inline-grid;place-items:center;flex:none;width:28px;height:28px;border-radius:7px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-account-device-icon>i{position:absolute;right:-2px;bottom:-2px;width:8px;height:8px;border-radius:50%;corner-shape:round;background:#8a939d;box-shadow:0 0 0 1.5px var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1))}
.kode-account-device-icon>i[data-online]{background:#1a7f37}body[data-ds-dark-theme] .kode-account-device-icon>i[data-online]{background:#3fb950}
.kode-account-tags{display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center}
.kode-account-qr{display:grid;justify-items:center;gap:8px;padding:14px 0 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-account-qr .kode-config-note{margin:0;text-align:center}
.kode-account-qr-frame{position:relative;display:inline-block}
.kode-account-qr-frame>img{display:block;width:132px;height:132px;box-sizing:border-box;padding:6px;border-radius:8px;background:#fff;box-shadow:0 0 0 .5px var(--dsw-alias-border-l2)}
.kode-account-qr[data-state=scanned] .kode-account-qr-frame::after{content:'';position:absolute;inset:0;border-radius:8px;background:rgba(255,255,255,.82)}
.kode-account-qr-frame>svg,.kode-account-qr-frame>.ic{position:absolute;inset:0;margin:auto;z-index:1;color:#1a7f37}
.kode-account-loading{display:flex;align-items:center;gap:8px;margin:0;padding:16px 0;color:var(--dsw-alias-label-tertiary);font-size:12px}
.kode-account-error{display:flex;align-items:flex-start;gap:6px;margin:0;color:var(--dsw-alias-state-error-primary,#cf222e);font-size:12px;line-height:18px}.kode-account-error>svg,.kode-account-error>.ic{flex:none;margin-top:2px}
.kode-account-error.is-standalone{padding:12px 0}
.kode-account-ok{display:flex;align-items:center;gap:6px;margin:0;color:#1a7f37;font-size:12px}body[data-ds-dark-theme] .kode-account-ok{color:#3fb950}
.kode-account-danger.kode-account-danger{color:var(--dsw-alias-state-error-primary,#cf222e)}
.kode-account-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 10%,transparent)}
@container(max-width:520px){.kode-account-row{flex-wrap:wrap;gap:10px}.kode-account-actions{max-width:none;justify-content:flex-start}.kode-account-input{width:100%}.kode-account-actions:has(>.kode-account-input){flex:1 1 100%}.kode-account-actions>.kode-account-input{flex:1}}
.kode-account-dot{display:inline-block;width:8px;height:8px;border-radius:50%;corner-shape:round;flex:none;background:var(--dsw-alias-label-quaternary,#6b7280)}
.kode-account-avatar>.kode-account-dot{position:absolute;right:-1px;bottom:-1px;z-index:2;border:0;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-1))}
.kode-dot-online{background:#22c55e}
.kode-dot-warn{background:#f59e0b}
.kode-dot-error{background:#ef4444}
.kode-dot-idle,.kode-dot-off{background:#6b7280}
.kode-account-copy{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}
.kode-account-name{font-size:12px;font-weight:600;line-height:1.25;letter-spacing:-0.01em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-account-sub{font-size:11px;line-height:1.25;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-secondary-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kode-pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.kode-pill-online{background:color-mix(in srgb,#22c55e 16%,transparent);color:#22c55e}
.kode-pill-warn{background:color-mix(in srgb,#f59e0b 16%,transparent);color:#f59e0b}
.kode-pill-error{background:color-mix(in srgb,#ef4444 16%,transparent);color:#ef4444}
.kode-secondary-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.kode-success-note{color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-sidebar-session-actions{display:flex;flex:1;min-width:0;flex-direction:column;gap:6px}
.kode-sidebar-session-actions[data-collapsed="true"]{flex:none;width:36px}
.kode-account-launcher>span{flex:1;min-width:0}
.kode-device-switcher{box-sizing:border-box;display:flex;align-items:center;min-width:0;width:100%;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2);background:transparent;transition:background-color 120ms ease,border-color 120ms ease}
.kode-device-switcher>span{flex:1;min-width:0;width:100%}
.kode-device-switcher[data-remote="true"]{background:var(--dsw-specific-sidebar-nav-item-active,color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent));border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}
.kode-device-switcher[data-collapsed="true"]{border:0;background:transparent}
.kode-account-update{--kode-upd-color:var(--dsw-alias-label-tertiary);position:relative;display:grid;place-items:center;flex:none;box-sizing:border-box;width:28px;height:28px;padding:0;border:0;border-radius:7px;color:var(--kode-upd-color);background:transparent;cursor:pointer;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}
.kode-account-update[data-update-state="available"]{--kode-upd-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-account-update[data-update-state="ready"]{--kode-upd-color:var(--dsw-alias-state-success-primary,#1a7f37)}
.kode-account-update[data-update-state="error"]{--kode-upd-color:var(--dsw-alias-state-error-primary,#cf222e)}
body[data-ds-dark-theme] .kode-account-update[data-update-state="ready"]{--kode-upd-color:var(--dsw-alias-state-success-primary,#3fb950)}
body[data-ds-dark-theme] .kode-account-update[data-update-state="error"]{--kode-upd-color:var(--dsw-alias-state-error-primary,#f85149)}
.kode-account-update:not([data-update-state="idle"]){background:color-mix(in srgb,var(--kode-upd-color) 14%,transparent);border:.5px solid color-mix(in srgb,var(--kode-upd-color) 36%,transparent)}
.kode-account-update:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-account-update:not([data-update-state="idle"]):hover:not(:disabled){background:color-mix(in srgb,var(--kode-upd-color) 22%,transparent)}
.kode-account-update:disabled{cursor:default}
.kode-account-update[data-update-state="busy"]::after{content:"";position:absolute;bottom:1px;left:0;width:var(--kode-update-progress,0%);height:2px;background:currentColor;border-radius:2px}
@media(prefers-reduced-motion:no-preference){.kode-account-update[data-update-state="busy"]>:is(svg,.ic){animation:kode-loading-spin 850ms linear infinite}}
/* The collapsed rail is a 36px footer stack centered in the 82px rail:
   from top to bottom -> [Update?] -> [Activity bell] -> [Settings gear] -> [Account avatar]. */
.kode-account-launcher[data-collapsed="true"]{flex-direction:column-reverse;align-items:center;gap:4px;width:36px;margin-inline:0;padding:0}
.kode-account-launcher[data-collapsed="true"]>span{flex:none;min-width:0;width:36px;order:0}
.kode-account-launcher[data-collapsed="true"]>.kode-account-quick-actions{flex-direction:column;align-items:center;gap:4px;width:36px;order:1}
.kode-account-launcher[data-collapsed="true"]>.kode-account-update{order:2}
.kode-account-launcher[data-collapsed="true"] .kode-account-icon-btn{width:36px;height:36px;border-radius:10px}
.kode-account-launcher[data-collapsed="true"] .kode-account-icon-badge{top:2px;right:2px;min-width:14px;height:14px;padding:0 3.5px;font-size:9.5px;line-height:14px}
.kode-account-launcher[data-collapsed="true"] .kode-account-update{width:32px;height:32px}
.kode-device-switcher-btn{box-sizing:border-box;display:flex;align-items:center;gap:7px;width:100%;min-height:29px;padding:4px 8px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px;cursor:pointer;text-align:left;transition:background-color 120ms ease,color 120ms ease}
.kode-device-switcher[data-remote="true"]:not([data-collapsed="true"]) .kode-device-switcher-btn{border-radius:0 7px 7px 0;font-weight:600}
.kode-device-switcher-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-device-switcher-btn:focus-visible,.kode-device-return-btn:focus-visible,.kode-remote-icon-btn:focus-visible,.kode-remote-new-session-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:-1px}
.kode-device-switcher-btn:disabled,.kode-device-return-btn:disabled{opacity:.5;cursor:default}
.kode-device-switcher-chevron{flex:none;color:var(--dsw-alias-label-tertiary)}
.kode-device-return-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:29px;padding:0;border:0;border-right:.5px solid var(--dsw-alias-border-l2);border-radius:7px 0 0 7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
.kode-device-return-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-device-switcher[data-collapsed="true"] .kode-device-switcher-btn{justify-content:center;height:36px;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px}
.kode-device-switcher[data-remote="true"][data-collapsed="true"] .kode-device-switcher-btn{flex-direction:column;gap:3px;background:var(--dsw-specific-sidebar-nav-item-active,color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent))}
[data-windows-titlebar] .kode-device-switcher[data-collapsed="true"][data-remote="false"]{display:none}
[class*="root"]:has([data-device-scope="remote"]) > [class*="logoRow"] > button[class*="brand"],
[class*="root"]:has([data-device-scope="remote"]) > [class*="footArea"],
[class*="root"]:has([data-device-scope="remote"]) [class*="panelList"]{display:none}
.kode-device-switcher[data-collapsed="true"] .kode-device-transport-tag{font-size:9px;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.kode-remote-shell-leading{display:flex;align-items:center;gap:4px}
.kode-remote-shell-leading > div:not(.kode-device-switcher) button:not([data-sidebar-opener]){display:none}
.kode-dot-loading{background:var(--dsw-alias-brand-primary,#5b8def);animation:kode-device-loading 1s ease-in-out infinite alternate}
@keyframes kode-device-loading{to{opacity:.35}}
@media(prefers-reduced-motion:reduce){.kode-dot-loading{animation:none}}
.kode-device-switcher-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-device-switcher-item{display:flex;align-items:center;gap:8px;min-width:0}
.kode-device-switcher-item>span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-device-transport-tag{flex:none;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:10px;font-weight:500;line-height:15px;white-space:nowrap}
.kode-remote-device-sidebar{display:flex;flex-direction:column;gap:6px;padding:0 6px 16px}
.kode-remote-ssh-header{display:flex;flex-direction:column;gap:6px;padding:0 6px 6px}
.kode-remote-device-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px;padding:2px 4px 6px;border-bottom:.5px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.kode-remote-device-banner-title{display:flex;align-items:center;gap:6px;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.kode-remote-device-state-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-count-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);color:var(--dsw-alias-label-tertiary);font-size:10px;font-weight:500;font-variant-numeric:tabular-nums}
.kode-remote-device-banner-actions{display:flex;align-items:center;gap:2px;flex:none}
.kode-remote-new-session-btn{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;line-height:18px;text-align:left;cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
.kode-remote-new-session-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-remote-new-session-btn>svg{flex:none;color:var(--dsw-alias-label-tertiary)}
.kode-remote-new-session-btn:hover>svg{color:var(--dsw-alias-label-primary)}
.kode-remote-form-host{display:flex;align-items:center;gap:7px;padding:6px 10px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);font-size:12.5px;color:var(--dsw-alias-label-primary)}
.kode-remote-form-host>strong{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.kode-remote-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
.kode-remote-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-remote-icon-btn:disabled{opacity:.45;cursor:default}
.kode-remote-empty{margin:0;padding:8px 8px;font-size:12px}
.kode-remote-group{display:flex;flex-direction:column;gap:1px}
.kode-remote-group-head{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary)}
.kode-remote-group-head>span:last-child{margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums;opacity:.8}
.kode-remote-group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-session-row{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;transition:background-color 120ms ease}
.kode-remote-session-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-remote-session-row.is-active{background:var(--dsw-specific-sidebar-nav-item-active,color-mix(in srgb,var(--dsw-alias-label-primary) 9%,transparent))}
.kode-remote-session-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.kode-remote-session-copy>strong{font-size:12.5px;font-weight:500;line-height:17px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-session-copy>small{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-sidebar-compact{display:flex;flex-direction:column;align-items:center;gap:6px;padding:4px}
.kode-remote-compact-item{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:9px;border:0;background:transparent;cursor:pointer;padding:0;transition:background-color 120ms ease}
.kode-remote-compact-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-remote-compact-item.is-active{background:var(--dsw-specific-sidebar-nav-item-active,color-mix(in srgb,var(--dsw-alias-label-primary) 11%,transparent))}
.kode-remote-empty-stage{display:flex;align-items:center;justify-content:center;height:100%;min-height:320px;padding:24px}
.kode-remote-empty-card{display:flex;flex-direction:column;gap:12px;max-width:440px;padding:22px 24px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
.kode-remote-conv-title{display:flex;align-items:center;gap:10px;min-width:0}
.kode-remote-conv-heading{min-width:0;display:flex;flex-direction:column}
.kode-remote-conv-heading>strong{font-size:14px;font-weight:600;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-conv-heading>.kode-config-note{margin:1px 0 0;font-size:12px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-conversation>.kode-shared-messages{padding:20px calc(var(--dsh-composer-side-clearance,16px) + 16px) 12px;gap:0}
.kode-remote-chat-column{box-sizing:border-box;width:100%;max-width:var(--dsh-chat-content-width,840px);margin:0 auto;display:flex;flex-direction:column;gap:18px;min-width:0}
.kode-remote-load-older{display:flex;justify-content:center;padding:0 0 6px}
.kode-remote-waiting{text-align:center;padding:32px 0}
.kode-remote-user-row{display:flex;flex-direction:column;align-items:flex-end;gap:8px;min-width:0}
.kode-remote-user-context{align-self:stretch}
.kode-remote-user-stack{display:flex;flex-direction:column;align-items:flex-end;gap:8px;min-width:0;max-width:min(calc(var(--dsh-chat-content-width,748px) * .702),82%)}
.kode-remote-attachments{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:100%}
.kode-remote-attachment-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-secondary);font-size:12px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-user-bubble{box-sizing:border-box;max-width:100%;padding:10px 16px;border-radius:var(--dsw-radius-xl,18px);background:var(--dsw-specific-bubble,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.kode-remote-assistant-row{display:flex;flex-direction:column;gap:12px;min-width:0;font-size:var(--dsh-content-font-size,14px);line-height:calc(24px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-primary)}
.kode-remote-assistant-body{min-width:0;overflow-wrap:anywhere}
.kode-remote-assistant-body .md-table-wide{box-sizing:border-box;width:100%;max-width:100%;overflow-x:auto}
.kode-remote-assistant-body .md-table-wide>table{min-width:100%}
.kode-remote-turn-fold{display:flex;flex-direction:column;min-width:0}
.kode-remote-turn-process{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:calc(33px + var(--dsh-content-font-delta,0px));padding:0 0 8px;border:0;border-bottom:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:var(--dsh-content-font-size,14px);text-align:left;cursor:pointer;transition:color .12s ease}
.kode-remote-turn-process:hover{color:var(--dsw-alias-label-secondary)}
.kode-remote-turn-process:focus-visible,.kode-remote-step-header:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-remote-turn-process-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
.kode-remote-turn-chevron{flex:none;transition:transform .12s ease}
.kode-remote-step-group{display:flex;flex-direction:column;min-width:0}
.kode-remote-step-header{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;padding:2px 0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:var(--dsh-content-font-size,14px);text-align:left;cursor:pointer;transition:color .12s ease}
.kode-remote-step-header:hover{color:var(--dsw-alias-label-secondary)}
.kode-remote-step-icon{display:inline-flex;align-items:center;justify-content:center;flex:none}
.kode-remote-step-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-fold-body{display:flex;flex-direction:column;gap:4px;padding:8px 0 4px;min-width:0}
.kode-remote-fold-body>.kode-remote-assistant-row{padding:4px 0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.kode-remote-tool-row{padding:1px 0}
.kode-remote-tool-row>.kode-tool-heading{min-height:26px;padding:2px 0}
.kode-remote-tool-row>.kode-tool-heading:disabled{cursor:default}
.kode-remote-interaction-card{width:100%;max-width:100%;margin:4px 0}
.kode-remote-system-notice{margin:0;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.kode-remote-running{display:inline-flex;align-items:center;gap:8px;padding:4px 0;font-size:13px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.kode-remote-running>svg{animation:kode-spin .9s linear infinite}
@keyframes kode-spin{to{transform:rotate(360deg)}}
.kode-remote-conversation>.kode-remote-composer{padding:8px calc(var(--dsh-composer-side-clearance,16px) + 16px) 16px;border-top:0}
.kode-remote-composer-card{box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width,var(--dsh-chat-content-width,840px));margin:0 auto;padding:12px 14px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xl,18px);background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform));display:flex;flex-direction:column;gap:8px;transition:border-color .15s ease,box-shadow .15s ease}
.kode-remote-composer-card:focus-within{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 55%,var(--dsw-alias-border-l2))}
.kode-remote-composer-input{box-sizing:border-box;width:100%;min-height:44px;max-height:200px;resize:vertical;padding:0;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px);line-height:1.55}
.kode-remote-composer-input::placeholder{color:var(--dsw-alias-label-tertiary)}
.kode-remote-composer-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.kode-remote-composer-meta{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-remote-composer-actions{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.kode-worktree-root-row{align-items:flex-start;flex-wrap:wrap;gap:10px}
.kode-worktree-root-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto;min-width:min(100%,280px)}
.kode-worktree-root-input{flex:1 1 200px;min-width:180px;font-family:var(--dsw-font-mono,monospace);font-size:12px}
.kode-worktrees-section{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px}
.kode-worktrees-section.is-solo{flex:1 1 auto;min-height:0;margin-bottom:0}
.kode-worktrees-section.is-solo.is-collapsed{flex:none;margin-bottom:2px}
.kode-worktrees-section.is-rail-compact{align-items:center;width:100%;margin-bottom:0}
.kode-worktrees-section-header{flex:none;display:flex;align-items:center;gap:4px;height:var(--workspace-toolbar-height,30px);padding-left:var(--dsh-sidebar-row-padding,12px);margin-right:-4px;padding-right:1px;box-sizing:border-box;border-radius:var(--dsw-radius-md);overflow:hidden;color:var(--dsw-alias-label-tertiary);cursor:pointer;user-select:none}
.kode-worktrees-section-label{position:relative;left:-1px;flex:none;white-space:nowrap;font-size:12px;font-weight:500;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-worktrees-section-status{display:inline-flex;align-items:center;gap:5px;margin-left:2px;flex:none}
.kode-worktrees-section-header:hover .kode-worktrees-header-actions,.kode-worktrees-section-header:focus-within .kode-worktrees-header-actions{opacity:1;pointer-events:auto}
.kode-worktrees-clean-btn{position:relative}
.kode-wt-header-btn-dot{position:absolute;right:5px;top:5px;width:5px;height:5px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-wt-nav-badge{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:16px;padding:0 5px;border-radius:999px;font-size:10.5px;font-weight:500;line-height:1;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-wt-section-activity-dot{display:inline-grid;place-items:center;flex:none;width:10px;height:10px;box-sizing:border-box;border:2px solid var(--dsw-specific-sidebar-fill);border-radius:50%;corner-shape:round}
.kode-wt-section-activity-dot[data-status="ongoing"]{background:#3b82f6;animation:kode-ws-pulse 2000ms ease-in-out infinite}
.kode-wt-section-activity-dot[data-status="awaiting"]{background:var(--dsw-alias-state-warning-primary,#f0bd55);animation:kode-ws-pulse 2000ms ease-in-out infinite}
.kode-worktrees-section-body{min-width:0}
.kode-worktrees-section:not(.is-solo) .kode-worktrees-section-body{max-height:42cqh;overflow-x:hidden;overflow-y:auto}
.kode-worktrees-section.is-solo .kode-worktrees-section-body{flex:1 1 auto;min-height:0;overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable}
.kode-worktrees-nest-body{display:flex;flex-direction:column;gap:1px;padding:0 0 3px}
.kode-wt-nest-empty{padding:4px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.kode-wt-tree-group{display:flex;flex-direction:column;min-width:0}
.kode-wt-tree-parent{position:relative;display:flex;align-items:center;gap:8px;width:100%;height:29px;padding:0 6px 0 10px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;line-height:20px;text-align:left;cursor:pointer;box-sizing:border-box}
.kode-wt-tree-parent:hover,.kode-wt-tree-parent:focus-within,.kode-wt-tree-child:hover,.kode-wt-tree-child:focus-within{background:var(--dsw-alias-interactive-bg-hover)}
.kode-wt-tree-parent:focus-visible,.kode-wt-tree-child:focus-visible,.kode-wt-tree-more:focus-visible,.kode-wt-row-icon-btn:focus-visible,.kode-wt-repo-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-wt-folder-seat{position:relative;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary)}
.kode-wt-folder-seat .glyph-caret{display:none;transition:transform 140ms ease}
.kode-wt-tree-parent[aria-expanded=false] .kode-wt-folder-seat .glyph-caret{transform:rotate(-90deg)}
.kode-wt-tree-parent:hover .kode-wt-folder-seat .glyph-folder,.kode-wt-tree-parent:focus-visible .kode-wt-folder-seat .glyph-folder{display:none}
.kode-wt-tree-parent:hover .kode-wt-folder-seat .glyph-caret,.kode-wt-tree-parent:focus-visible .kode-wt-folder-seat .glyph-caret{display:inline-flex}
.kode-wt-tree-title-wrap{flex:1;min-width:0;display:flex;align-items:center;gap:6px}
.kode-wt-tree-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-wt-tree-subtag{flex:none;font-size:10px;font-weight:500;color:var(--dsw-alias-label-tertiary)}
.kode-wt-tree-subtag.is-warn{color:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-wt-row-trailing-rest{flex:none;display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.kode-wt-row-trailing-actions{flex:none;display:none;align-items:center;gap:2px}
.kode-wt-tree-parent:hover .kode-wt-row-trailing-rest,.kode-wt-tree-parent:focus-within .kode-wt-row-trailing-rest,.kode-wt-tree-child:hover .kode-wt-row-trailing-rest,.kode-wt-tree-child:focus-within .kode-wt-row-trailing-rest{display:none}
.kode-wt-tree-parent:hover .kode-wt-row-trailing-actions,.kode-wt-tree-parent:focus-within .kode-wt-row-trailing-actions,.kode-wt-tree-child:hover .kode-wt-row-trailing-actions,.kode-wt-tree-child:focus-within .kode-wt-row-trailing-actions{display:inline-flex}
.kode-wt-row-icon-btn{display:inline-grid;place-items:center;width:22px;height:22px;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-wt-row-icon-btn:hover{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}
.kode-wt-row-icon-btn.is-danger:hover{color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-wt-tree-children{display:flex;flex-direction:column;gap:1px}
.kode-wt-tree-child{position:relative;display:flex;align-items:center;gap:8px;width:100%;min-height:29px;padding:2px 6px 2px calc(24px + var(--dsh-workspace-indent,0px));border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer;box-sizing:border-box}
.kode-wt-child-seat{position:relative;width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary)}
.kode-wt-child-dot{position:absolute;right:0;bottom:0;width:7px;height:7px;box-sizing:border-box;border:1.5px solid var(--dsw-specific-sidebar-fill);border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-tertiary)}
.kode-wt-child-dot[data-tone=running]{background:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-wt-child-dot[data-tone=info]{background:var(--dsw-alias-state-business-primary,#2563eb)}
.kode-wt-child-dot[data-tone=success]{background:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-wt-child-dot[data-tone=warning]{background:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-wt-child-dot[data-tone=danger]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-wt-tree-child-body{flex:1;min-width:0}
.kode-wt-tree-branch{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,monospace);font-size:12px}
.kode-wt-tree-hint{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.kode-wt-tree-hint[data-tone=active]{color:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-wt-tree-hint[data-tone=info]{color:var(--dsw-alias-state-business-primary,#2563eb)}
.kode-wt-tree-hint[data-tone=warning]{color:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-wt-tree-hint[data-tone=danger]{color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-wt-tree-more{display:flex;align-items:center;width:100%;height:26px;padding:0 8px 0 calc(24px + 28px);border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11.5px;text-align:left;cursor:pointer;box-sizing:border-box}
.kode-wt-tree-more:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-wt-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--dsw-alias-label-tertiary)}
.kode-wt-dot[data-tone=running]{background:var(--dsw-alias-state-success-primary,#16a34a);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 22%,transparent)}
.kode-wt-dot[data-tone=info]{background:var(--dsw-alias-state-business-primary,#2563eb)}
.kode-wt-dot[data-tone=success]{background:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-wt-dot[data-tone=warning]{background:var(--dsw-alias-state-warning-primary,#d97706)}
.kode-wt-dot[data-tone=danger]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-wt-toolbar{align-items:center;gap:12px;flex-wrap:wrap}
.kode-wt-header-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.kode-wt-search{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);min-width:200px}
.kode-wt-search input{border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;width:100%;min-width:0}
.kode-wt-list-section{display:flex;flex-direction:column;gap:14px}
.kode-wt-repo-card{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-module-platform);overflow:hidden}
.kode-wt-repo-card.is-highlighted{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 55%,var(--dsw-alias-border-l2))}
.kode-wt-repo-head{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;padding:12px 16px}
.kode-wt-repo-toggle,.kode-wt-repo-identity{display:inline-flex;align-items:center;gap:8px;min-width:0;border:0;padding:2px 4px;margin:-2px -4px;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left}
.kode-wt-repo-toggle{cursor:pointer}
.kode-wt-repo-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-wt-repo-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .14s ease}
.kode-wt-repo-toggle[aria-expanded=false] .kode-wt-repo-chevron{transform:rotate(-90deg)}
.kode-wt-repo-icon{flex:none;color:var(--dsw-alias-label-secondary)}
.kode-wt-repo-title{font-size:14px;font-weight:600;line-height:20px;white-space:nowrap}
.kode-wt-repo-path{font-size:12px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,monospace);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px}
.kode-wt-repo-count{font-size:12px;color:var(--dsw-alias-label-secondary);padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));white-space:nowrap}
.kode-wt-repo-meta{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-wt-primary-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:var(--dsw-radius-xs);font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));font-family:var(--dsw-font-mono,monospace)}
.kode-wt-repo-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}
.kode-wt-primary-explain{margin:0;padding:0 16px 14px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-secondary)}
.kode-wt-primary-explain code{font-family:var(--dsw-font-mono,monospace);font-size:12px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary)}
.kode-wt-inline-notice{margin:0 16px 8px}
.kode-wt-repo-card>.kode-worktree-conflict,.kode-wt-repo-card>.kode-worktree-error{margin:0 16px 10px}
.kode-wt-table{display:flex;flex-direction:column;border-top:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}
.kode-wt-table-head,.kode-wt-row{display:grid;grid-template-columns:minmax(220px,1.55fr) minmax(200px,1.25fr) auto;align-items:center;gap:14px;padding:10px 16px;box-sizing:border-box}
.kode-wt-table-head{padding-top:7px;padding-bottom:7px;font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary);background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 55%,var(--dsw-alias-bg-base));border-bottom:.5px solid var(--dsw-alias-border-l3)}
.kode-wt-table-head .is-right{text-align:right}
.kode-wt-row{border-bottom:.5px solid var(--dsw-alias-border-l3)}
.kode-wt-row:last-child{border-bottom:0}
.kode-wt-row:hover{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 45%,transparent)}
.kode-wt-col-main{display:flex;flex-direction:column;gap:3px;min-width:0}
.kode-wt-branch-line{display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap}
.kode-wt-branch-name{font-family:var(--dsw-font-mono,monospace);font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.kode-wt-base{font-size:12px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,monospace);white-space:nowrap}
.kode-wt-mr-link{font-size:11.5px;font-weight:500;color:var(--dsw-alias-state-business-primary,#2563eb);text-decoration:none;padding:0 5px;border-radius:4px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 10%,transparent)}
.kode-wt-mr-link:hover{text-decoration:underline}
.kode-wt-path-line{display:flex;align-items:center;gap:6px;min-width:0;padding-left:13px;flex-wrap:wrap}
.kode-wt-path{font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,monospace);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.kode-wt-col-status{display:flex;flex-direction:column;gap:3px;min-width:0}
.kode-wt-status-pills{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.kode-wt-status-detail{font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.kode-wt-col-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}
.kode-wt-discard-trigger{color:var(--dsw-alias-label-tertiary)}
.kode-wt-discard-trigger:hover{color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-wt-confirm-bar{grid-column:1 / -1;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:4px;padding:8px 12px;border-radius:var(--dsw-radius-sm);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent)}
.kode-wt-confirm-text{font-size:12.5px;color:var(--dsw-alias-label-primary)}
.kode-wt-confirm-actions{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.kode-wt-drift-group{display:flex;flex-direction:column;gap:10px;margin-top:4px}
.kode-wt-subhead{margin:4px 0 0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
@media(max-width:760px){
  .kode-wt-table-head{display:none}
  .kode-wt-row{grid-template-columns:1fr;gap:8px}
  .kode-wt-col-actions{justify-content:flex-start;padding-left:13px}
}
.kode-worktree-pill{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--dsw-radius-xs);border:.5px solid var(--dsw-alias-border-l3);font-size:11px;line-height:16px;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:transparent}
.kode-worktree-pill[data-tone=active],.kode-worktree-pill[data-tone=info]{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 35%,var(--dsw-alias-border-l3))}
.kode-worktree-pill[data-tone=success]{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,var(--dsw-alias-border-l3))}
.kode-worktree-pill[data-tone=warning]{color:var(--dsw-alias-state-warning-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 45%,var(--dsw-alias-border-l3))}
.kode-worktree-pill[data-tone=danger]{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,var(--dsw-alias-border-l3))}
.kode-worktree-conflict{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:var(--dsw-radius-sm);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}
.kode-worktree-conflict-title{margin:0;color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px}
.kode-worktree-conflict-files{display:flex;flex-wrap:wrap;gap:4px}
.kode-worktree-conflict-file{padding:1px 5px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06));font-size:11px;font-family:var(--dsw-font-mono,monospace)}
.kode-session-worktree-status{display:flex;flex-direction:column;gap:6px;padding:4px 8px 6px}
.kode-session-worktree-badges,.kode-session-worktree-bar,.kode-session-worktree-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-session-worktree-controls,.kode-session-worktree-bar{justify-content:space-between}
.kode-session-worktree-switch{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-worktree-error{margin:2px 0 0}
.kode-ref-chip{display:inline-flex;align-items:center;gap:4px;vertical-align:baseline;padding:1px 7px;margin:0 2px;border-radius:var(--dsw-radius-xs,6px);border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.24));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:18px;font-weight:500;white-space:nowrap;max-width:100%}
.kode-ref-chip-icon{flex:0 0 auto;opacity:.85}
.kode-ref-chip-label{overflow:hidden;text-overflow:ellipsis;max-width:260px}
.kode-ref-chip-badge{padding:0 4px;border-radius:4px;background:color-mix(in srgb,currentColor 10%,transparent);font-size:10px;line-height:15px;font-weight:600;opacity:.8}
.kode-ref-chip--bot{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 30%,var(--dsw-alias-border-l3,transparent));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 9%,transparent)}
.kode-ref-chip--node{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 30%,var(--dsw-alias-border-l3,transparent));background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 9%,transparent)}
.kode-ref-chip--workspace{color:var(--dsw-alias-state-warning-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 30%,var(--dsw-alias-border-l3,transparent));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 9%,transparent)}

/* The board and parent navigation keep semantic glyphs with round status dots. */
.kode-panel-symbol{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;color:var(--dsw-alias-label-secondary)}
.kode-panel-symbol-dot{position:absolute;right:-2.5px;bottom:-2.5px;box-sizing:border-box;width:8px;height:8px;border-radius:50%;corner-shape:round;box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background:var(--dsw-alias-label-tertiary);pointer-events:none}
.kode-panel-symbol-dot[data-st=running]{background:#3b82f6}
.kode-panel-symbol-dot[data-st=delegating]{background:#7c3aed}
body[data-ds-dark-theme] .kode-panel-symbol-dot[data-st=delegating]{background:#a78bfa}
.kode-panel-symbol-dot[data-st=awaiting]{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)),inset 0 0 0 1.75px var(--dsw-static-amber-500,#f59e0b)}
body[data-ds-dark-theme] .kode-panel-symbol-dot[data-st=awaiting]{box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)),inset 0 0 0 1.75px var(--dsw-static-amber-400,#f7ad31)}
.kode-panel-symbol-dot[data-st=done]{background:var(--dsw-alias-state-success-primary,#22c55e)}
body[data-ds-dark-theme] .kode-panel-symbol-dot[data-st=done]{background:var(--dsw-alias-state-success-secondary,#4ed17e)}
.kode-panel-symbol-dot[data-st=failed]{background:var(--dsw-alias-state-error-primary,#d1453b)}
.kode-panel-symbol-dot[data-st=idle]{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)),inset 0 0 0 1.75px var(--dsw-alias-label-tertiary)}
.kode-panel-tag-cluster{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}
.kode-panel-tag-cluster>.kode-settings-tag{max-width:9em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* ── Partner sidebar: peer top-level section above Workspaces, IM rows, hover-reveal actions and narrow rail ── */
.kode-bots-section{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px}
.kode-bots-section.is-solo{flex:1 1 auto;min-height:0;margin-bottom:0}
.kode-bots-section.is-solo.is-collapsed{flex:none;margin-bottom:2px}
.kode-bots-section.is-solo .kode-bots-section-body{flex:1 1 auto;min-height:0;margin-left:-4px;margin-right:calc(1px - var(--dsh-sidebar-inline-padding,8px));padding-left:4px;padding-right:calc(var(--dsh-sidebar-inline-padding,8px) - 1px);overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable}
@container scroll-state(scrollable: bottom){.kode-bots-section.is-solo .kode-bots-section-body{overflow-y:hidden}}
.kode-bots-section-header{flex:none;display:flex;align-items:center;gap:4px;height:var(--workspace-toolbar-height,30px);padding-left:var(--dsh-sidebar-row-padding,12px);margin-right:-4px;padding-right:1px;box-sizing:border-box;border-radius:var(--dsw-radius-md);overflow:hidden;color:var(--dsw-alias-label-tertiary);cursor:pointer;user-select:none}
.kode-bots-section-label{position:relative;left:-1px;flex:none;white-space:nowrap;font-size:12px;font-weight:500;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-bots-section-status{display:inline-flex;align-items:center;gap:4px;margin-left:2px;flex:none}
.kode-bots-header-actions{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:4px;opacity:0;pointer-events:none;transition:opacity 120ms ease}
.kode-bots-section-header:hover .kode-bots-header-actions,.kode-bots-section-header:focus-within .kode-bots-header-actions,.kode-bots-header-actions:focus-within{opacity:1;pointer-events:auto}
[class*="root"][class*="collapsed"] .kode-bots-header-actions{display:none}
.kode-bots-header-button{display:inline-grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background 120ms ease,color 120ms ease}
.kode-bots-header-button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-bots-header-button[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-bots-header-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-bots-collapse-btn,.kode-worktrees-collapse-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:0;min-width:0;margin-left:-4px;overflow:hidden;opacity:0;pointer-events:none;transition:width 120ms ease,margin-left 120ms ease,opacity 120ms ease,background 120ms ease,color 120ms ease}
.kode-bots-section-header:hover .kode-bots-collapse-btn,.kode-bots-section-header:focus-within .kode-bots-collapse-btn,.kode-bots-collapse-btn:focus-visible,.kode-worktrees-section-header:hover .kode-worktrees-collapse-btn,.kode-worktrees-section-header:focus-within .kode-worktrees-collapse-btn,.kode-worktrees-collapse-btn:focus-visible{width:28px;margin-left:0;opacity:1;pointer-events:auto}
.kode-bots-section.is-rail-compact{align-items:center;width:100%;margin-bottom:0}
.kode-bots-rail-compact{display:flex;flex-direction:column;align-items:center;gap:6px;width:38px}
.kode-bots-rail-avatar-btn,.kode-bots-rail-hub{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;padding:0;border:0;border-radius:11px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background 120ms ease}
.kode-bots-rail-avatar-btn:hover,.kode-bots-rail-hub:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-bots-rail-avatar-btn:focus-visible,.kode-bots-rail-hub:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-bots-rail-avatar-btn.is-selected{background:color-mix(in srgb,#1d4ed8 9%,transparent)}
body[data-ds-dark-theme] .kode-bots-rail-avatar-btn.is-selected{background:rgba(255,255,255,.08)}
.kode-bots-rail-avatar-btn.is-selected::after{content:"";position:absolute;right:-3px;top:7px;bottom:7px;width:3px;border-radius:2px;background:#1d4ed8;pointer-events:none}
body[data-ds-dark-theme] .kode-bots-rail-avatar-btn.is-selected::after{background:#eef2fa}
.kode-bots-rail-avatar-btn.is-selected .kode-bot-avatar-frame{box-shadow:0 0 0 2px #182235}
body[data-ds-dark-theme] .kode-bots-rail-avatar-btn.is-selected .kode-bot-avatar-frame{box-shadow:0 0 0 2px #eef2fa}
.kode-bots-rail-avatar-btn>.kode-bot-badge,.kode-bots-rail-hub-badge{position:absolute;right:1px;top:1px;z-index:2;pointer-events:none}
.kode-bots-rail-avatar-btn>.kode-bot-badge,.kode-bots-rail-hub-badge .kode-bot-badge{box-sizing:border-box;min-width:15px;height:15px;padding:0 4px;border:.5px solid var(--dsw-alias-border-l1,rgba(15,23,42,.16));border-radius:999px;background:var(--dsw-alias-bg-module-platform,#e8ecf4);color:var(--dsw-alias-label-primary,#141926);font-size:9.5px;line-height:14px;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
body[data-ds-dark-theme] .kode-bots-rail-avatar-btn>.kode-bot-badge,body[data-ds-dark-theme] .kode-bots-rail-hub-badge .kode-bot-badge{border-color:var(--dsw-alias-border-l1,rgba(255,255,255,.16));background:var(--dsw-alias-bg-module-platform,#242834);color:var(--dsw-alias-label-primary,#eef2f9)}
.kode-bots-rail-avatar-btn[data-bot-state=done]>.kode-bot-badge{background:var(--dsw-alias-state-success-primary,#22c55e);border-color:transparent;color:#08180e}
body[data-ds-dark-theme] .kode-bots-rail-avatar-btn[data-bot-state=done]>.kode-bot-badge{background:var(--dsw-alias-state-success-secondary,#4ed17e);color:#08180e}
.kode-bots-rail-pending-dot{position:absolute;right:3px;top:3px;z-index:2;width:8px;height:8px;border-radius:50%;corner-shape:round;background:var(--dsw-static-amber-500,#f59e0b);box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill)}
.kode-bots-rail-pin-divider{display:block;width:22px;height:1.5px;margin:1px auto;border-radius:1px;background:var(--dsw-alias-border-l1,rgba(127,127,127,.28))}
.kode-bots-rail-divider{display:block;width:22px;height:1px;margin:7px auto 9px;background:var(--dsw-alias-border-l3,rgba(127,127,127,.22))}
@media(prefers-reduced-motion:reduce){.kode-bots-section-chevron,.kode-worktrees-section-chevron,.kode-bots-collapse-btn,.kode-worktrees-collapse-btn,.kode-bots-header-actions,.kode-ws-collapse-slot,.kode-ws-collapse-btn,.kode-ws-section-chevron,.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="searchSlot"],.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="headerActions"]{transition:none}}
.kode-bot-meta-top{position:relative;display:flex;align-items:center;gap:6px;min-width:0}
.kode-bot-meta-top:not(:has(.kode-bot-time)){padding-right:22px}
.kode-bot-line:not(:has(>.kode-bot-pin)) .kode-bot-meta-top:not(:has(.kode-bot-time)){padding-right:0}
.kode-bot-name-wrap{display:inline-flex;align-items:center;gap:4px;flex:1;min-width:0;overflow:hidden}
.kode-bot-name-wrap>.kode-bot-name{flex:0 1 auto;min-width:0}
.kode-pin-inline{display:inline-flex;align-items:center;justify-content:center;flex:none;width:11px;height:11px;color:rgba(20,25,38,.42);transition:opacity 120ms ease}
body[data-ds-dark-theme] .kode-pin-inline{color:rgba(238,242,249,.46)}
.kode-bot-row.has-banner .kode-pin-inline{color:rgba(20,25,38,.56)}
body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pin-inline{color:rgba(238,242,249,.58)}
.kode-bot-meta-bottom{display:flex;align-items:center;gap:6px;min-width:0;min-height:16px}
.kode-bot-meta-bottom .kode-bot-sub{flex:1;min-width:0}
.kode-bot-meta-bottom .kode-pending-badge{max-width:min(68%,112px)}
.kode-bot-time{flex:none;margin-left:auto;min-width:18px;text-align:right;font-size:11px;line-height:14px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;transition:opacity 120ms ease}
body[data-ds-dark-theme] .kode-bot-badge{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#9ea8be)}
.kode-bot-row.has-banner .kode-bot-badge{padding:0 5px;font-size:9.5px;font-weight:600;border-color:rgba(15,23,42,.18);background:color-mix(in srgb,rgba(255,255,255,.95) 92%,#0f172a);color:#1e293b;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-bot-badge{border-color:rgba(255,255,255,.18);background:color-mix(in srgb,rgba(17,19,24,.94) 88%,#ffffff);color:#eef2f9}
.kode-bot-line[data-bot-state=done] .kode-bot-badge{border-color:transparent;background:transparent;color:#15803d}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done] .kode-bot-badge{border-color:transparent;background:transparent;color:#6ee7a0}
.kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{padding:0 5px;border-color:rgba(22,163,74,.42);background:color-mix(in srgb,rgba(255,255,255,.96) 88%,#22c55e);color:#166534;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{border-color:rgba(78,209,126,.42);background:color-mix(in srgb,rgba(17,19,24,.94) 84%,#22c55e);color:#6ee7a0}
.kode-bot-pin{position:absolute;right:8px;top:7px;z-index:4;display:inline-grid;place-items:center;width:18px;height:18px;padding:0;border:0;border-radius:5px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);cursor:pointer;opacity:0;pointer-events:none;transition:color 120ms ease,background 120ms ease,opacity 120ms ease}
.kode-bot-line:is(:hover,:focus-within)>.kode-bot-pin{opacity:1;pointer-events:auto}
.kode-bot-line:is(:hover,:focus-within) .kode-bot-time,.kode-bot-line:is(:hover,:focus-within) .kode-pin-inline{opacity:0}
.kode-bot-pin:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-bot-pin[aria-pressed=true]{color:var(--dsw-alias-label-primary)}
.kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin{background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 78%,transparent);box-shadow:0 0 0 .5px color-mix(in srgb,var(--dsw-alias-border-l2) 65%,transparent)}
body[data-ds-dark-theme] .kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin{background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 76%,transparent)}
.kode-bot-pin[aria-pressed=true]:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-bot-pin:focus-visible{opacity:1;pointer-events:auto;outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.kode-bot-pin[aria-busy=true]{opacity:.6;cursor:progress}
@media(prefers-reduced-motion:reduce){.kode-bot-pin,.kode-pin-inline,.kode-bot-time{transition:none}}
.kode-bot-pin-error{margin:4px 4px 0;padding:5px 8px;border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 10%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:11px;line-height:15px}
/* Keep row dimensions fixed (no reflow); distinguish active tab with GPU protrusion, elevation, flush right spine and pointer. */
.kode-bots-list.is-sections{padding:4px 7px 6px 0;gap:8px}
.kode-bot-line{overflow:visible;border-radius:10px;corner-shape:round;transition:transform 150ms cubic-bezier(.2,.8,.2,1)}
.kode-bot-line>.kode-bot-row{position:relative;z-index:1;border-radius:inherit;padding-right:10px;border:1px solid rgba(15,23,42,.065);transition:background 150ms ease,border-color 150ms ease,box-shadow 150ms ease,filter 150ms ease}
body[data-ds-dark-theme] .kode-bot-line>.kode-bot-row{border-color:rgba(255,255,255,.06)}
.kode-bot-line:not([data-selected=true]):not([data-bot-state=running]):not([data-bot-state=delegating]) .kode-bot-sub{color:var(--dsw-alias-label-tertiary)}
.kode-bot-line:not([data-selected=true])[data-bot-state=running]>.kode-bot-row{border-color:rgba(100,142,204,.32)}
.kode-bot-line:not([data-selected=true])[data-bot-state=delegating]>.kode-bot-row{border-color:rgba(147,121,191,.38)}
/* Working activity rings (v6 C1 180° point-symmetric counter-flow) + Plan B restrained center-symmetric breathing glow:
   running uses Cobalt Blue, delegating uses Iris Violet. Transparent ring base preserves full 180° trough-to-crest contrast;
   wash ::after sits strictly inside the 1.75px rim with an opacity-only at 50% 50% radial breath (zero unidirectional sweep). */
.kode-bot-line[data-bot-state=running]{--kode-bot-ring-base:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);--kode-bot-ring-glint:#93c5fd;--kode-bot-ring-glow:radial-gradient(ellipse 50% 60% at 50% 50%,rgba(59,113,232,.085) 0%,rgba(88,140,242,.044) 52%,rgba(88,140,242,.013) 84%,transparent 100%);--kode-bot-ring-stream:linear-gradient(90deg,rgba(59,113,232,0.369) 0.0%,rgba(67,121,235,0.442) 6.3%,rgba(79,132,239,0.544) 12.5%,rgba(91,144,243,0.653) 18.8%,rgba(103,155,248,0.758) 25.0%,rgba(117,165,249,0.850) 31.3%,rgba(128,173,250,0.920) 37.5%,rgba(134,178,251,0.965) 43.8%,rgba(137,180,251,0.980) 50.0%,rgba(134,178,251,0.965) 56.3%,rgba(128,173,250,0.920) 62.5%,rgba(117,165,249,0.850) 68.8%,rgba(103,155,248,0.758) 75.0%,rgba(91,144,243,0.653) 81.3%,rgba(79,132,239,0.544) 87.5%,rgba(67,121,235,0.442) 93.8%,rgba(59,113,232,0.369) 100.0%)}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=running]{--kode-bot-ring-base:#5596ff;--kode-bot-ring-glint:#cfe3ff;--kode-bot-ring-glow:radial-gradient(ellipse 50% 60% at 50% 50%,rgba(92,156,255,.105) 0%,rgba(85,150,255,.055) 52%,rgba(85,150,255,.016) 84%,transparent 100%);--kode-bot-ring-stream:linear-gradient(90deg,rgba(85,150,255,0.369) 0.0%,rgba(95,158,255,0.442) 6.3%,rgba(109,169,255,0.544) 12.5%,rgba(124,180,255,0.653) 18.8%,rgba(138,191,255,0.758) 25.0%,rgba(152,199,255,0.850) 31.3%,rgba(163,205,255,0.920) 37.5%,rgba(170,209,255,0.965) 43.8%,rgba(172,211,255,0.980) 50.0%,rgba(170,209,255,0.965) 56.3%,rgba(163,205,255,0.920) 62.5%,rgba(152,199,255,0.850) 68.8%,rgba(138,191,255,0.758) 75.0%,rgba(124,180,255,0.653) 81.3%,rgba(109,169,255,0.544) 87.5%,rgba(95,158,255,0.442) 93.8%,rgba(85,150,255,0.369) 100.0%)}
.kode-bot-line[data-bot-state=delegating]{--kode-bot-ring-base:#7c3aed;--kode-bot-ring-glint:#ddd6fe;--kode-bot-ring-glow:radial-gradient(ellipse 50% 60% at 50% 50%,rgba(124,58,237,.082) 0%,rgba(146,94,243,.042) 52%,rgba(146,94,243,.013) 84%,transparent 100%);--kode-bot-ring-stream:linear-gradient(90deg,rgba(124,58,237,0.369) 0.0%,rgba(130,67,239,0.442) 6.3%,rgba(138,80,241,0.544) 12.5%,rgba(146,94,243,0.653) 18.8%,rgba(154,107,246,0.758) 25.0%,rgba(164,122,248,0.850) 31.3%,rgba(172,134,249,0.920) 37.5%,rgba(177,142,250,0.965) 43.8%,rgba(178,144,250,0.980) 50.0%,rgba(177,142,250,0.965) 56.3%,rgba(172,134,249,0.920) 62.5%,rgba(164,122,248,0.850) 68.8%,rgba(154,107,246,0.758) 75.0%,rgba(146,94,243,0.653) 81.3%,rgba(138,80,241,0.544) 87.5%,rgba(130,67,239,0.442) 93.8%,rgba(124,58,237,0.369) 100.0%)}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=delegating]{--kode-bot-ring-base:#a78bfa;--kode-bot-ring-glint:#f5f3ff;--kode-bot-ring-glow:radial-gradient(ellipse 50% 60% at 50% 50%,rgba(167,139,250,.105) 0%,rgba(146,94,243,.055) 52%,rgba(146,94,243,.016) 84%,transparent 100%);--kode-bot-ring-stream:linear-gradient(90deg,rgba(167,139,250,0.369) 0.0%,rgba(172,147,251,0.442) 6.3%,rgba(180,158,251,0.544) 12.5%,rgba(188,169,252,0.653) 18.8%,rgba(195,180,253,0.758) 25.0%,rgba(203,188,253,0.850) 31.3%,rgba(208,195,254,0.920) 37.5%,rgba(212,199,254,0.965) 43.8%,rgba(213,200,254,0.980) 50.0%,rgba(212,199,254,0.965) 56.3%,rgba(208,195,254,0.920) 62.5%,rgba(203,188,253,0.850) 68.8%,rgba(195,180,253,0.758) 75.0%,rgba(188,169,252,0.653) 81.3%,rgba(180,158,251,0.544) 87.5%,rgba(172,147,251,0.442) 93.8%,rgba(167,139,250,0.369) 100.0%)}
.kode-bot-line[data-bot-state=awaiting]{--kode-bot-ring-base:var(--dsw-static-amber-500,#f59e0b);--kode-bot-ring-glint:#fde68a}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=awaiting]{--kode-bot-ring-base:var(--dsw-static-amber-400,#f7ad31);--kode-bot-ring-glint:#fef3c7}
.kode-bot-line[data-bot-state=done]{--kode-bot-ring-base:var(--dsw-alias-state-success-primary,#22c55e);--kode-bot-ring-glint:#a7f3d0}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done]{--kode-bot-ring-base:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-bot-ring-glint:#d1fae5}
.kode-bot-line[data-bot-state=failed]{--kode-bot-ring-base:var(--dsw-alias-state-error-primary,#dc2626);--kode-bot-ring-glint:#fca5a5}
body[data-ds-dark-theme] .kode-bot-line[data-bot-state=failed]{--kode-bot-ring-base:#ef4444;--kode-bot-ring-glint:#fca5a5}
.kode-bot-work-wash{position:absolute;inset:0;z-index:0;border-radius:inherit;corner-shape:round;pointer-events:none;background:none}
.kode-bot-line[data-bot-state=running]>.kode-bot-work-wash{z-index:2;box-shadow:0 0 3px color-mix(in srgb,var(--kode-bot-ring-base) 32%,transparent)}
.kode-bot-line[data-bot-state=delegating]>.kode-bot-work-wash{z-index:2;box-shadow:0 0 3px color-mix(in srgb,var(--kode-bot-ring-base) 36%,transparent)}
.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-work-wash::after{content:"";position:absolute;inset:1.75px;border-radius:calc(10px - 1.75px);corner-shape:round;pointer-events:none;background-image:var(--kode-bot-ring-glow);will-change:opacity;animation:kode-bot-wash-breathe 3200ms ease-in-out infinite}
.kode-bot-line[data-bot-state=awaiting]>.kode-bot-work-wash{box-shadow:0 0 3px color-mix(in srgb,var(--kode-bot-ring-base) 36%,transparent);animation:kode-beacon-glow-echo 2000ms ease-in-out infinite}
.kode-bot-line[data-bot-state=done]>.kode-bot-work-wash{box-shadow:0 0 2.5px color-mix(in srgb,var(--kode-bot-ring-base) 28%,transparent)}
@keyframes kode-bot-wash-breathe{0%,100%{opacity:.58}50%{opacity:1}}
.kode-bot-work-ring{position:absolute;inset:0;z-index:3;box-sizing:border-box;padding:1.75px;border-radius:inherit;corner-shape:round;overflow:hidden;contain:paint;isolation:isolate;pointer-events:none;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude;background:transparent;transition:opacity 200ms ease}
.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating]) .kode-bot-work-ring::before,.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating]) .kode-bot-work-ring::after{content:"";position:absolute;inset:0 -260px;pointer-events:none;background-image:var(--kode-bot-ring-stream);background-size:260px 100%;background-position:64px 0;background-repeat:repeat-x;--kode-half-feather:linear-gradient(to bottom,#000 0%,#000 34%,rgba(0,0,0,.72) 50%,rgba(0,0,0,.24) 62%,transparent 74%);-webkit-mask-image:var(--kode-half-feather);mask-image:var(--kode-half-feather);will-change:transform;animation:kode-aura-stream-260 2600ms linear infinite}
.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating]) .kode-bot-work-ring::after{transform:rotate(180deg);animation-name:kode-aura-stream-260-rev}
.kode-bot-line[data-bot-state=awaiting] .kode-bot-work-ring{background:var(--kode-bot-ring-base);-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100%25' height='100%25'%3E%3Crect x='0.875' y='0.875' rx='9.125' ry='9.125' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-dasharray='7 5.5' style='width:calc(100%25 - 1.75px);height:calc(100%25 - 1.75px)'/%3E%3C/svg%3E") 0 0/100% 100% no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100%25' height='100%25'%3E%3Crect x='0.875' y='0.875' rx='9.125' ry='9.125' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-dasharray='7 5.5' style='width:calc(100%25 - 1.75px);height:calc(100%25 - 1.75px)'/%3E%3C/svg%3E") 0 0/100% 100% no-repeat;-webkit-mask-composite:source-over;mask-composite:add;animation:kode-beacon-double 2000ms ease-in-out infinite}
.kode-bot-line[data-bot-state=done] .kode-bot-work-ring{background:linear-gradient(145deg,var(--kode-bot-ring-glint) 0%,var(--kode-bot-ring-base) 34%,color-mix(in srgb,var(--kode-bot-ring-base) 68%,transparent) 70%,color-mix(in srgb,var(--kode-bot-ring-glint) 82%,var(--kode-bot-ring-base)) 100%);animation:kode-serene-twinkle 3600ms cubic-bezier(.45,.05,.55,.95) infinite}
.kode-bot-line[data-bot-state=failed] .kode-bot-work-ring{background:var(--kode-bot-ring-base);animation:none}
/* Pointer motion applied to the external ▶ indicator and its ghost. */
@keyframes kode-bot-pointer-main{0%,18%,100%{transform:translate3d(0,-50%,0)}46%,56%{transform:translate3d(1.75px,-50%,0)}}
@keyframes kode-bot-pointer-ghost{0%,14%{transform:translate3d(0,-50%,0) scaleY(.96);opacity:0}38%{transform:translate3d(1.3px,-50%,0) scaleY(1);opacity:.38}78%,100%{transform:translate3d(3px,-50%,0) scaleY(1.03);opacity:0}}
@keyframes kode-bot-arrow-appear{from{opacity:0}to{opacity:1}}
.kode-motion-paused .kode-bot-work-ring,.kode-motion-paused .kode-bot-work-ring::before,.kode-motion-paused .kode-bot-work-ring::after,.kode-motion-paused .kode-bot-work-wash,.kode-motion-paused .kode-bot-work-wash::after,.kode-motion-paused .kode-bot-line[data-selected=true]::before,.kode-motion-paused .kode-bot-line[data-selected=true]::after{animation-play-state:paused !important}
@media(prefers-reduced-motion:reduce){.kode-bot-work-ring,.kode-bot-work-ring::before,.kode-bot-work-ring::after,.kode-bot-work-wash,.kode-bot-work-wash::after,.kode-bot-line[data-selected=true]::before,.kode-bot-line[data-selected=true]::after{animation:none !important;will-change:auto}.kode-bot-line[data-selected=true]::before{opacity:0 !important}.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating]) .kode-bot-work-ring{opacity:.95}.kode-bot-line:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-work-wash::after{opacity:.78}.kode-bot-line[data-bot-state=awaiting] .kode-bot-work-ring{opacity:.92}.kode-bot-line[data-bot-state=awaiting]>.kode-bot-work-wash{opacity:.16}.kode-bot-line[data-bot-state=done] .kode-bot-work-ring{opacity:.78}.kode-bot-line .kode-bot-avatar-frame,.kode-bot-line[data-selected=true] .kode-bot-avatar-frame,.kode-bot-line[data-selected=true]>.kode-bot-item.has-banner.is-image::before,.kode-bot-line[data-selected=true]::after,.kode-bot-row.is-selected::after{transition:none}}
.kode-bot-line[data-selected=true]{--kode-selection-ink:#1d4ed8;--kode-selection-outline:rgba(255,255,255,.94);--kode-selection-rim:rgba(15,23,42,.10);--kode-selection-lift:0 4px 14px rgba(15,23,42,.12),0 1px 3px rgba(15,23,42,.07);z-index:4;transform:translate3d(2px,0,0)}
body[data-ds-dark-theme] .kode-bot-line[data-selected=true]{--kode-selection-ink:#eef2fa;--kode-selection-outline:rgba(14,17,24,.88);--kode-selection-rim:rgba(255,255,255,.28);--kode-selection-lift:0 5px 16px rgba(0,0,0,.36),0 1px 3px rgba(0,0,0,.24)}
.kode-bot-line[data-selected=true]>.kode-bot-work-ring{clip-path:inset(0 4px 0 0)}
.kode-bot-line[data-selected=true]>.kode-bot-row,body[data-ds-dark-theme] .kode-bot-line[data-selected=true]>.kode-bot-row{color:var(--dsw-alias-label-primary);border-color:var(--kode-selection-rim);border-right-color:var(--kode-selection-ink);box-shadow:var(--kode-selection-lift)}
.kode-bot-line[data-selected=true]:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-row,body[data-ds-dark-theme] .kode-bot-line[data-selected=true]:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-row{border-color:transparent;border-right-color:var(--kode-selection-ink)}
.kode-bot-row.is-selected::after{content:"";position:absolute;right:0;top:0;bottom:0;width:3px;border-radius:0;background:var(--kode-selection-ink);box-shadow:-1px 0 0 var(--kode-selection-outline);pointer-events:none;z-index:4;transition:filter 150ms ease}
.kode-bot-line[data-selected=true]:hover .kode-bot-row.is-selected::after{filter:brightness(1.12)}
.kode-bot-line[data-selected=true]::before{content:"";position:absolute;left:calc(100% + 2px);top:50%;width:6.5px;height:15px;background:var(--kode-selection-ink);clip-path:path("M0 1.2 Q0 -0.6 1.3 0.8 L6.1 6.5 Q6.9 7.5 6.1 8.5 L1.3 14.2 Q0 15.6 0 13.8 Z");opacity:0;transform:translate3d(0,-50%,0);will-change:transform,opacity;animation:kode-bot-pointer-ghost 2200ms cubic-bezier(.28,.08,.28,1) infinite;pointer-events:none;z-index:5}
.kode-bot-line[data-selected=true]::after{content:"";position:absolute;left:calc(100% + 2px);top:50%;width:6.5px;height:15px;transform:translate3d(0,-50%,0);background:var(--kode-selection-ink);clip-path:path("M0 1.2 Q0 -0.6 1.3 0.8 L6.1 6.5 Q6.9 7.5 6.1 8.5 L1.3 14.2 Q0 15.6 0 13.8 Z");pointer-events:none;z-index:6;will-change:transform,opacity;transition:filter 150ms ease;animation:kode-bot-pointer-main 2200ms cubic-bezier(.42,.04,.32,1) infinite,kode-bot-arrow-appear 200ms ease-out both}
.kode-bot-line[data-selected=true]:hover::after{filter:brightness(1.12)}
.kode-bot-line[data-selected=true]>.kode-bot-pin{right:10px}
.kode-bot-row.is-selected:not(.has-banner){background:#ffffff}
body[data-ds-dark-theme] .kode-bot-row.is-selected:not(.has-banner){background:var(--dsw-alias-bg-module-platform)}
.kode-bot-item.has-banner.is-image::before{background:linear-gradient(90deg,rgba(255,255,255,.9),rgba(255,255,255,.60)),var(--kode-bot-banner-img) right center/cover no-repeat;opacity:.65}
body[data-ds-dark-theme] .kode-bot-item.has-banner.is-image::before{background:linear-gradient(90deg,rgba(20,22,27,.78),rgba(20,22,27,.53)),var(--kode-bot-banner-img) right center/cover no-repeat;opacity:.36}
.kode-bot-line[data-selected=true]>.kode-bot-item.has-banner.is-image::before{opacity:.92;filter:brightness(1.05) saturate(1.06);transition:opacity 160ms ease,filter 160ms ease}
.kode-bot-item.has-banner.is-image.is-selected:hover::before{opacity:.94}
.kode-bot-line .kode-bot-avatar-frame{transition:box-shadow 150ms ease}
.kode-bot-line[data-selected=true] .kode-bot-avatar-frame{box-shadow:0 2px 6px rgba(0,0,0,.24)}
body[data-ds-dark-theme] .kode-bot-line[data-selected=true] .kode-bot-avatar-frame{box-shadow:0 2px 6px rgba(0,0,0,.36)}
.kode-bot-line[data-selected=true] .kode-bot-time{color:var(--dsw-alias-label-secondary)}
.kode-bot-line[data-selected=true] .kode-bot-name{font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-bots-list.is-sections .kode-bot-item.has-banner.is-image:not(.is-selected)::before{opacity:.42}
.kode-bots-list.is-sections .kode-bot-item.has-banner.is-image:not(.is-selected):hover::before,.kode-bots-list.is-sections .kode-bot-line:not([data-selected=true]):hover>.kode-bot-item.has-banner.is-image::before{opacity:.72}
.kode-bots-list.is-sections .kode-bot-item.has-banner.is-gradient:not(.is-selected){--kode-bot-recede-scrim:color-mix(in srgb,var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base)) 28%,transparent);background:linear-gradient(var(--kode-bot-recede-scrim),var(--kode-bot-recede-scrim)),var(--kode-bot-banner-bg)}
.kode-bots-list.is-sections .kode-bot-line:not([data-selected=true]):hover>.kode-bot-item.has-banner.is-gradient{--kode-bot-recede-scrim:color-mix(in srgb,var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base)) 10%,transparent)}
.kode-bots-list.is-sections .kode-bot-line:not([data-selected=true]):not(:hover)>.kode-bot-row.has-banner .kode-bot-name{color:color-mix(in srgb,var(--dsw-alias-label-primary) 86%,var(--dsw-alias-label-secondary))}
.kode-bots-list.is-sections .kode-bot-line .kode-agent-avatar-art{transition:opacity 150ms ease}
.kode-bots-list.is-sections .kode-bot-line:not([data-selected=true]):not(:hover) .kode-agent-avatar-art{opacity:.88}
@media(prefers-reduced-motion:reduce){.kode-bot-line,.kode-bot-line>.kode-bot-row,.kode-bot-item.has-banner.is-image::before,.kode-bots-list.is-sections .kode-bot-line .kode-agent-avatar-art{transition:none}}
/* Expanded sidebar partner card already carries .kode-bot-work-ring; hide the inner avatar orbit ring while preserving Plan A corner status dot motion. */
.kode-bot-row .kode-bot-avatar-frame .kode-agent-avatar>.kode-agent-avatar-face{display:none;animation:none}
.kode-bot-row .kode-bot-avatar-frame .kode-agent-avatar>.kode-agent-avatar-face::before{content:none;animation:none}
.kode-bot-row .kode-bot-avatar-frame .kode-agent-avatar:not([data-avatar-state=idle])>.kode-agent-avatar-art{--kode-avatar-notch:radial-gradient(circle at calc(100% - var(--kode-avatar-dot) / 2 + 1px) calc(100% - var(--kode-avatar-dot) / 2 + 1px),transparent calc(var(--kode-avatar-dot) / 2 + 1.75px),#000 calc(var(--kode-avatar-dot) / 2 + 2.25px));-webkit-mask:var(--kode-avatar-notch);mask:var(--kode-avatar-notch)}
.kode-bot-row .kode-bot-avatar-frame .kode-agent-avatar>.kode-agent-avatar-dot{right:-1px;bottom:-1px;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
.kode-bot-row .kode-bot-avatar-frame .kode-agent-avatar[data-avatar-state=awaiting]>.kode-agent-avatar-dot{background:color-mix(in srgb,var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base)) 88%,transparent);box-shadow:inset 0 0 0 1.75px var(--kode-avatar-ring),0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
.kode-bots-list.is-rail .kode-bot-pin-rail{display:flex;flex-wrap:wrap;gap:10px 8px;padding:6px 6px 8px 10px}
.kode-bots-list.is-rail .kode-bot-rail-item{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;width:56px;flex:none;padding:0;border:0;background:none;color:var(--dsw-alias-label-secondary);cursor:default}
.kode-bots-list.is-rail .kode-bot-rail-open{display:flex;flex-direction:column;align-items:center;gap:4px;width:100%;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer}
.kode-bots-list.is-rail .kode-bot-rail-open:hover{color:var(--dsw-alias-label-primary)}
.kode-bots-list.is-rail .kode-bot-rail-open:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:8px}
.kode-bots-list.is-rail .kode-bot-avatar-frame{position:relative}
.kode-bots-list.is-rail .kode-bot-rail-item.is-selected .kode-bot-avatar-frame{box-shadow:0 0 0 2px #182235}
body[data-ds-dark-theme] .kode-bots-list.is-rail .kode-bot-rail-item.is-selected .kode-bot-avatar-frame{box-shadow:0 0 0 2px #eef2fa}
.kode-bots-list.is-rail .kode-bot-rail-item.is-selected .kode-bot-rail-name{color:var(--dsw-alias-label-primary);font-weight:500}
.kode-bots-list.is-rail .kode-bot-avatar-frame>.kode-bot-rail-pin{position:absolute;left:-3px;top:-3px;z-index:4;display:inline-grid;place-items:center;width:13px;height:13px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-base,#ffffff);color:rgba(20,25,38,.62);box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));pointer-events:none}
.kode-bots-list.is-rail .kode-bot-rail-item:has(>.kode-pending-badge) .kode-bot-avatar-frame>.kode-bot-rail-pin{top:auto;bottom:-2px}
body[data-ds-dark-theme] .kode-bots-list.is-rail .kode-bot-avatar-frame>.kode-bot-rail-pin{background:var(--dsw-alias-bg-module-platform,#242834);color:rgba(238,242,249,.72)}
.kode-bots-list.is-rail .kode-bot-avatar-frame>.kode-bot-badge{position:absolute;right:-4px;top:-4px;z-index:2;background:var(--dsw-alias-bg-module-platform,#e8ecf4);border:.5px solid var(--dsw-alias-border-l1,rgba(15,23,42,.16));color:var(--dsw-alias-label-primary,#141926);box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
.kode-bots-list.is-rail .kode-bot-rail-item[data-bot-state=done] .kode-bot-avatar-frame>.kode-bot-badge{background:var(--dsw-alias-state-success-primary,#22c55e);border-color:transparent;color:#08180e}
body[data-ds-dark-theme] .kode-bots-list.is-rail .kode-bot-rail-item[data-bot-state=done] .kode-bot-avatar-frame>.kode-bot-badge{background:var(--dsw-alias-state-success-secondary,#4ed17e);color:#08180e}
.kode-bots-list.is-rail .kode-bot-rail-name{max-width:56px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:14px}
/* ── Partner settings (Plan A): unified settings-card layout inside the in-conversation 设置 view ── */
[data-conversation-scroll]:has(.kode-bot-settings-view)>[data-composer-seat]{display:none}
.kode-bot-settings-view{padding:16px clamp(16px,4vw,40px) 32px}
.kode-bot-settings-view .kode-settings-page.kode-bot-settings{max-width:940px;margin:0 auto;padding-bottom:32px}
.kode-bot-settings-topbar{position:sticky;top:12px;z-index:10;overflow:hidden;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 0 16px;padding:12px 16px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 58%,transparent);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px)}
.kode-bot-settings-topbar>*{position:relative;z-index:1}
.kode-bot-settings-topbar.has-banner{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent);color:var(--dsw-alias-label-primary);box-shadow:0 8px 22px rgba(0,0,0,.12)}
.kode-bot-settings-topbar.has-banner.is-gradient{background:var(--kode-bot-banner-bg)}
.kode-bot-settings-topbar.has-banner.is-image{background:var(--dsw-alias-bg-module-platform)}
.kode-bot-settings-topbar.has-banner.is-image::before{content:"";position:absolute;inset:0;background:var(--kode-bot-banner-img) right center/cover no-repeat;opacity:.68;-webkit-mask-image:linear-gradient(90deg,rgba(0,0,0,.18) 0%,rgba(0,0,0,.58) 52%,rgba(0,0,0,.82) 100%);mask-image:linear-gradient(90deg,rgba(0,0,0,.18) 0%,rgba(0,0,0,.58) 52%,rgba(0,0,0,.82) 100%);pointer-events:none}
.kode-bot-settings-topbar.has-banner .kode-bot-brand-sub{color:color-mix(in srgb,var(--dsw-alias-label-primary) 78%,transparent)}
.kode-bot-settings-topbar.has-banner .kode-bot-saved-indicator{text-shadow:0 1px 2px rgba(0,0,0,.18)}
.kode-bot-settings-topbar.is-dirty-bar{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 45%,var(--dsw-alias-border-l2))}
.kode-bot-brand-left{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 220px}
.kode-bot-brand-meta{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-bot-brand-title{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.kode-bot-brand-title>h2{margin:0;font-size:17px;font-weight:600;line-height:24px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bot-brand-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bot-top-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.kode-bot-dirty-indicator{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 14%,transparent);color:var(--dsw-alias-state-warning-primary,#d97706);font-size:12px;font-weight:500;white-space:nowrap}
.kode-bot-dirty-indicator::before{content:"";width:6px;height:6px;border-radius:50%;corner-shape:round;background:currentColor}
.kode-bot-saved-indicator{font-size:12px;color:var(--dsw-alias-state-success-primary,#22c55e);white-space:nowrap}
.kode-bot-settings-nav{position:static;display:inline-flex;flex-direction:row;flex-wrap:nowrap;align-items:center;gap:4px;width:100%;max-width:100%;align-self:stretch;box-sizing:border-box;margin:0 0 22px;padding:0;overflow-x:auto;scrollbar-width:none;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);border-radius:0;background:transparent}
.kode-settings-page .kode-settings-nav.kode-bot-settings-nav{display:flex;width:100%;margin:0 0 22px;padding:0;gap:4px;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);border-radius:0;background:transparent}
.kode-bot-settings-nav::-webkit-scrollbar{display:none}
.kode-bot-settings-nav>button,.kode-settings-page .kode-settings-nav.kode-bot-settings-nav>button{display:inline-flex;align-items:center;justify-content:center;flex:none;gap:5px;min-width:0;min-height:36px;padding:6px 10px 8px;border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;text-align:center;white-space:nowrap;cursor:pointer;transition:color 120ms ease,border-color 120ms ease}
.kode-bot-settings-nav>button:hover,.kode-settings-page .kode-settings-nav.kode-bot-settings-nav>button:hover{background:transparent;color:var(--dsw-alias-label-primary)}
.kode-bot-settings-nav>button[aria-current=page],.kode-settings-page .kode-settings-nav.kode-bot-settings-nav>button[aria-current=page]{background:transparent;color:var(--dsw-alias-label-primary);box-shadow:none;border-bottom-color:var(--dsw-alias-state-business-primary,#4353d8);font-weight:600}
.kode-bot-settings-nav>button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-bot-row-copy{display:flex;flex-direction:column;gap:2px;flex:1 1 200px;min-width:0}
.kode-bot-row-control{flex:0 1 220px;min-width:0;max-width:100%}
.kode-bot-row-control.is-wide{flex:0 1 320px;min-width:0;max-width:100%}
.kode-bot-settings .kode-bot-default-workspace{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,min(340px,50%));gap:10px 20px}
.kode-bot-default-workspace-control,.kode-bot-default-workspace-control .kode-field{min-width:0;max-width:100%}
.kode-bot-default-workspace-control .kode-field{grid-template-columns:minmax(0,1fr)}
.kode-bot-default-workspace-control .kode-field-select{width:100%;max-width:100%}
.kode-bot-default-workspace-control .kode-field-select>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-bot-home-path{display:flex;align-items:center;justify-content:flex-end}
.kode-bot-home-path>.kode-settings-tag{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:2px 8px}
@container (max-width:480px){.kode-bot-settings .kode-bot-default-workspace{grid-template-columns:minmax(0,1fr)}.kode-bot-home-path{justify-content:flex-start}}
.kode-bot-row-block{flex-direction:column;align-items:stretch;gap:8px}
.kode-bot-row-inline{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.kode-bot-input{box-sizing:border-box;width:100%;min-width:0;min-height:36px;padding:7px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}
.kode-bot-textarea{box-sizing:border-box;width:100%;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.55;resize:vertical}
.kode-bot-input:focus-visible,.kode-bot-textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-bot-textarea-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}
.kode-bot-banner-split{display:flex;flex-direction:column;gap:12px}
.kode-bot-danger-title{color:var(--dsw-alias-state-error-primary,#d1453b)}
.kode-bot-danger-card{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1453b) 38%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1453b) 4%,var(--dsw-alias-settings-card-fill))}
.kode-bot-appearance-inline .kode-avatar-preview{width:100%;box-sizing:border-box}
.kode-bot-appearance-inline .kode-avatar-preview[data-has-background=true]{aspect-ratio:auto}
.kode-bot-appearance-inline .kode-avatar-preview[data-has-background=true]>img,.kode-bot-appearance-inline .kode-avatar-preview[data-has-background=true]>video{width:100%;height:auto;object-fit:contain}
.kode-bot-sync-notice{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#c98a12) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#c98a12) 10%,transparent);font-size:12px}
.kode-bot-sync-notice>ul{margin:0;padding-left:18px}
.kode-bot-home-migration-notice{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 8%,transparent)}
.kode-bot-delegation-inherit{flex-direction:row;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5865f2) 8%,transparent)}
.kode-bot-delegation-inherit-copy{display:flex;flex-direction:column;gap:2px;flex:1 1 240px;min-width:0}
.kode-bot-delegation-prompt-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;width:100%}
.kode-bot-delegation-create-hint{margin:2px 0 0}
.kode-bot-segmented{flex-wrap:wrap;padding:3px;gap:2px;border:.5px solid var(--dsw-alias-border-l3);border-radius:10px}
.kode-bot-segmented>button{padding:5px 11px;font-size:12px;line-height:18px;white-space:nowrap;transition:background 150ms ease,color 150ms ease}
.kode-bot-segmented>button[aria-checked=true],.kode-bot-segmented>button[aria-selected=true]{background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.18);font-weight:500}
.kode-bot-segmented>button:not([aria-checked=true]):not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-bot-segmented>button:disabled{opacity:.55;cursor:default}
.kode-bot-segmented>button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-bot-memory-row{gap:10px 16px;flex-wrap:wrap}
.kode-bot-memory-overview{display:flex;flex-direction:column;gap:10px}
.kode-bot-memory-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr));gap:12px}
.kode-bot-memory-stat{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);min-width:0}
.kode-bot-memory-stat-val{font-size:20px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.kode-bot-memory-energy{display:flex;align-items:center;gap:8px;min-height:25px}
.kode-bot-memory-energy-bar{flex:1 1 80px;width:auto;height:6px}
.kode-bot-memory-energy-bar[data-low=true]>span{background:var(--dsw-alias-state-warning-primary,#c98a12)}
/* ── Notch CLI multi-select trigger & popover (Plan C) ── */
.kode-notch-cli-anchor{position:relative;flex:0 1 auto;min-width:0}
.kode-notch-cli-trigger{display:inline-flex;align-items:center;justify-content:space-between;gap:10px;min-width:190px;max-width:100%;min-height:36px;padding:5px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer;transition:border-color 120ms ease,background-color 120ms ease}
.kode-notch-cli-trigger:hover:not(:disabled){border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-interactive-bg-hover)}
.kode-notch-cli-trigger:disabled{opacity:.5;cursor:default}
.kode-notch-cli-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-notch-cli-trigger-main{display:inline-flex;align-items:center;gap:8px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-notch-cli-stack{display:inline-flex;align-items:center;flex:none}
.kode-notch-cli-stack>.kode-notch-cli-avatar+.kode-notch-cli-avatar{margin-left:-5px}
.kode-notch-cli-avatar{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:var(--kode-notch-av-size,18px);height:var(--kode-notch-av-size,18px);border-radius:50%;corner-shape:round;background:var(--dsw-alias-bg-module-platform);box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base)}
.kode-notch-cli-avatar-art{display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;border-radius:inherit;overflow:hidden}
.kode-notch-cli-avatar-art>img{display:block;width:80%;height:80%;object-fit:contain}
.kode-notch-cli-avatar-mask{display:block;width:80%;height:80%;background:var(--dsw-alias-label-primary,currentColor);mask-repeat:no-repeat;mask-position:center;mask-size:contain;-webkit-mask-repeat:no-repeat;-webkit-mask-position:center;-webkit-mask-size:contain}
.kode-notch-cli-avatar[data-custom=true] .kode-notch-cli-avatar-art>img{width:100%;height:100%;object-fit:cover}
.kode-notch-cli-monogram{font-size:9px;font-weight:700;line-height:1;color:var(--dsw-alias-label-secondary)}
.kode-notch-cli-dot{position:absolute;right:-2px;bottom:-2px;width:7px;height:7px;border-radius:50%;corner-shape:round;box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base);background:var(--dsw-alias-label-tertiary)}
.kode-notch-cli-dot[data-level=ok]{background:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-notch-cli-dot[data-level=warn]{background:var(--dsw-static-amber-500,#f59e0b)}
.kode-notch-cli-dot[data-level=danger]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-notch-cli-dot[data-level=absent]{background:transparent;box-shadow:inset 0 0 0 1.4px var(--dsw-alias-label-tertiary),0 0 0 1.5px var(--dsw-alias-bg-base)}
.kode-notch-cli-picker{min-width:0;max-width:100%}
.kode-notch-cli-trigger{max-width:100%}
.kode-notch-cli-popover{position:absolute;right:0;top:calc(100% + 6px);z-index:40;width:min(320px,calc(100vw - 32px));max-width:calc(100vw - 32px);padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));box-shadow:0 12px 32px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:8px}
@media(max-width:600px){.kode-notch-cli-popover{left:0;right:auto}}
.kode-notch-cli-modes{display:flex;flex-direction:column;gap:4px;padding-bottom:8px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.kode-notch-cli-radio{display:flex;align-items:flex-start;gap:8px;width:100%;padding:7px 8px;border:1px solid transparent;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer}
.kode-notch-cli-radio:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-notch-cli-radio[aria-checked=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 35%,transparent)}
.kode-notch-cli-radio>span:last-child{display:flex;flex-direction:column;gap:1px;min-width:0}
.kode-notch-cli-radio strong{font-size:13px;font-weight:500}
.kode-notch-cli-radio-dot{flex:none;width:14px;height:14px;margin-top:2px;border-radius:50%;corner-shape:round;border:1.5px solid var(--dsw-alias-border-l1);box-sizing:border-box;position:relative}
.kode-notch-cli-radio[aria-checked=true] .kode-notch-cli-radio-dot{border-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-notch-cli-radio[aria-checked=true] .kode-notch-cli-radio-dot::after{content:"";position:absolute;inset:2.5px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-notch-cli-list{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow-y:auto}
.kode-notch-cli-option{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer}
.kode-notch-cli-option:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-notch-cli-check{display:inline-grid;place-items:center;flex:none;width:15px;height:15px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;font-size:11px;font-weight:700;line-height:1;color:#fff;background:transparent}
.kode-notch-cli-option[aria-checked=true] .kode-notch-cli-check{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);background:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-notch-cli-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-notch-cli-policy{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2);font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-notch-cli-policy>label{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.kode-notch-cli-done{padding:4px 10px;border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-state-business-primary,#3d6ff5);color:#fff;font:inherit;font-size:12px;font-weight:500;cursor:pointer}
.kode-notch-cli-footnote{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
/* ── Dialog left-text alignment ── */
.kode-agent-editor .kode-field>span,.kode-bot-quick-create .kode-field>span,.kode-bot-start .kode-field>span{display:block;min-width:0;text-align:left}
.kode-bot-quick-create,.kode-bot-start{text-align:left}
.kode-bot-workspaces-field,.kode-bot-workspaces-title>strong,.kode-bot-workspace-text,.kode-bot-workspace-text>strong,.kode-bot-workspace-text>span,.kode-bot-workspaces-note{text-align:left}
.kode-bot-quick-create .kode-watch-grid>*{min-width:0}
.kode-bot-routine-picks{display:flex;flex-wrap:wrap;justify-content:flex-start;gap:6px}
.kode-avatar-background-toggle{display:inline-flex;align-items:center;gap:8px;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);text-align:left;cursor:pointer}
.kode-avatar-background-toggle>input{flex:none;margin:0}
/* Voice input feedback */
.kode-voice-input{position:relative;display:inline-flex;align-items:center;--voice-accent:var(--dsw-alias-state-error-primary,#dc4758)}
.kode-voice-trigger[aria-pressed=true]{animation:kode-voice-ring 1.7s ease-out infinite}
.kode-voice-capsule{position:absolute;inset-inline-end:0;bottom:calc(100% + 10px);z-index:4;width:max-content;max-width:min(300px,72vw);padding:6px 8px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 4px 16px #0002;font-size:12px;animation:kode-voice-in .16s ease-out}
.kode-voice-capsule[data-error=true]{border-color:var(--voice-accent)}
.kode-voice-status-row,.kode-voice-wave{display:flex;align-items:center;gap:7px}
.kode-voice-clock{font-variant-numeric:tabular-nums;opacity:.7}
.kode-voice-status-row button{border:0;border-radius:5px;background:transparent;color:inherit;cursor:pointer;padding:1px 5px}
.kode-voice-status-row button:hover{background:var(--dsw-alias-bg-layer-2,#8882)}
.kode-voice-wave{height:16px;gap:2px;color:var(--voice-accent);--voice-min:.22;--voice-max:.56}
.kode-voice-capsule[data-speaking=true] .kode-voice-wave{--voice-min:.32;--voice-max:1}
.kode-voice-wave i{width:2px;height:13px;border-radius:2px;background:currentColor;animation:kode-voice-wave .62s ease-in-out infinite alternate}
.kode-voice-wave i:nth-child(2n){animation-duration:.45s;animation-delay:-.2s}
.kode-voice-wave i:nth-child(3n){animation-duration:.73s;animation-delay:-.36s}
.kode-voice-preview{margin-top:4px;max-height:6em;overflow:auto;overflow-wrap:anywhere;user-select:text}
@keyframes kode-voice-wave{from{transform:scaleY(var(--voice-min))}to{transform:scaleY(var(--voice-max))}}
@keyframes kode-voice-ring{from{box-shadow:0 0 0 0 color-mix(in srgb,var(--voice-accent) 38%,transparent)}to{box-shadow:0 0 0 6px transparent}}
@keyframes kode-voice-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
@media(prefers-reduced-motion:reduce){.kode-voice-trigger[aria-pressed=true],.kode-voice-capsule,.kode-voice-wave i{animation:none}}
/* Inline video previews */
.kode-video-card{display:grid;gap:5px;max-width:100%;overflow:hidden;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.kode-video-card video{display:block;max-width:100%;aspect-ratio:16/9;background:#171717}
.kode-video-card button{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:start;padding:5px 8px;cursor:pointer}
/* Model avatar rules (Interaction 1) & de-avatarized Agent settings */
.kode-agent-readonly-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;border-radius:8px;cursor:default}
.kode-avatar-redirect-banner{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px 14px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 30%,transparent);border-radius:var(--dsw-radius-xl);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 8%,transparent)}
.kode-avatar-redirect-banner>.kode-config-note{margin:0;flex:1 1 220px;color:var(--dsw-alias-label-secondary)}
.kode-background-pref-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 14px;padding-bottom:12px;margin-bottom:4px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.kode-background-pref-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 200px}
.kode-background-pref-copy>strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-background-pref-copy>.kode-config-note{margin:0}
.kode-avatar-rules-section{display:flex;flex-direction:column;gap:10px}
.kode-avatar-rules-header{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:10px 14px}
.kode-avatar-rules-heading{display:flex;align-items:flex-start;flex-wrap:wrap;gap:6px 8px;min-width:0;flex:1 1 240px}
.kode-avatar-rules-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:none}
.kode-avatar-rules-notice{margin:0;padding:8px 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-avatar-rules-card{padding:0;overflow:hidden}
.kode-avatar-rules-empty{margin:0;padding:18px 16px;text-align:center}
.kode-avatar-rule-row{padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l2);transition:background 120ms ease,opacity 140ms ease}
.kode-avatar-rule-row:last-child{border-bottom:0}
.kode-avatar-rule-row.is-disabled{opacity:.52}
.kode-avatar-rule-row.is-hit{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 9%,transparent);box-shadow:inset 2.5px 0 0 var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-avatar-rule-row.is-drag-over{box-shadow:inset 0 2px 0 var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-avatar-rule-head{display:flex;align-items:center;gap:8px;min-width:0}
.kode-avatar-rule-reorder{display:inline-flex;align-items:center;gap:2px;flex:none}
.kode-avatar-rule-order{flex:none;width:22px;text-align:center;font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}
.kode-rule-avatar-trigger{display:inline-flex;align-items:center;justify-content:center;flex:none;padding:2px;border:1px solid transparent;border-radius:9px;background:transparent;cursor:pointer}
.kode-rule-avatar-trigger:hover{border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-interactive-bg-hover)}
.kode-rule-avatar-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-avatar-rule-summary{flex:1 1 160px;min-width:0;display:flex;align-items:center;padding:3px 4px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.kode-avatar-rule-summary:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-avatar-rule-summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-rule-chips{display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0}
.kode-rule-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:5px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-size:11px;line-height:18px;white-space:nowrap}
.kode-rule-pill.is-agent{border-color:color-mix(in srgb,#14b8a6 36%,transparent);background:color-mix(in srgb,#14b8a6 12%,transparent);color:#0f766e}
.kode-rule-pill.is-model{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;border-color:color-mix(in srgb,#3b82f6 38%,transparent);background:color-mix(in srgb,#3b82f6 12%,transparent);color:#1d4ed8}
.kode-rule-pill.is-custom{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;border-color:color-mix(in srgb,#8b5cf6 40%,transparent);background:color-mix(in srgb,#8b5cf6 13%,transparent);color:#6d28d9}
.kode-rule-pill.is-all{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-family:inherit}
body[data-ds-dark-theme] .kode-rule-pill.is-agent{color:#99f6e4}
body[data-ds-dark-theme] .kode-rule-pill.is-model{color:#bfdbfe}
body[data-ds-dark-theme] .kode-rule-pill.is-custom{color:#e9d5ff}
.kode-rule-cross{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:700;padding:0 2px}
.kode-avatar-rule-actions{display:inline-flex;align-items:center;gap:5px;flex:none;margin-inline-start:auto}
.kode-rule-icon-btn{display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:background 120ms ease,color 120ms ease,transform 150ms ease}
.kode-rule-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-rule-icon-btn:disabled{opacity:.38;cursor:default}
.kode-rule-icon-btn.is-danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 14%,transparent)}
.kode-rule-chevron>svg{transition:transform 150ms ease}
.kode-rule-chevron.is-open>svg{transform:rotate(180deg)}
.kode-avatar-rule-drawer{margin-top:10px;padding:12px;border-radius:var(--dsw-radius-lg);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 32%,transparent);background:var(--dsw-alias-bg-module-platform);display:flex;flex-direction:column;gap:10px}
.kode-rule-avatar-bar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:8px 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill)}
.kode-rule-avatar-meta{display:flex;flex-direction:column;gap:2px;flex:1 1 160px;min-width:0}
.kode-rule-avatar-meta>strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-rule-avatar-meta>.kode-config-note{margin:0}
.kode-rule-avatar-btns{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:none}
.kode-rule-selector{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill)}
.kode-rule-selector-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px}
.kode-rule-selector-head>strong{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-rule-selector-head>.kode-config-note{margin:0;font-size:11px}
.kode-rule-chip-picker{display:flex;flex-wrap:wrap;gap:6px}
.kode-rule-pick-chip{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:background 110ms ease,border-color 110ms ease,color 110ms ease}
.kode-rule-pick-chip>code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.kode-rule-pick-chip:hover{border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.kode-rule-pick-chip.is-agent[aria-pressed=true]{border-color:color-mix(in srgb,#14b8a6 65%,transparent);background:color-mix(in srgb,#14b8a6 15%,transparent);color:#0f766e;font-weight:500}
.kode-rule-pick-chip.is-model[aria-pressed=true]{border-color:color-mix(in srgb,#3b82f6 68%,transparent);background:color-mix(in srgb,#3b82f6 16%,transparent);color:#1d4ed8;font-weight:500}
.kode-rule-pick-chip.is-wildcard[aria-pressed=true]{border-color:color-mix(in srgb,#8b5cf6 65%,transparent);background:color-mix(in srgb,#8b5cf6 16%,transparent);color:#6d28d9;font-weight:500}
body[data-ds-dark-theme] .kode-rule-pick-chip.is-agent[aria-pressed=true]{color:#ccfbf1}
body[data-ds-dark-theme] .kode-rule-pick-chip.is-model[aria-pressed=true]{color:#dbeafe}
body[data-ds-dark-theme] .kode-rule-pick-chip.is-wildcard[aria-pressed=true]{color:#ede9fe}
.kode-rule-family-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}
.kode-rule-family-group{display:flex;flex-direction:column;gap:6px;padding:8px 9px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-rule-family-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary)}
.kode-rule-custom-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding-top:8px;border-top:.5px dashed var(--dsw-alias-border-l2)}
.kode-rule-custom-label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.kode-rule-custom-tag{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:5px;border:.5px solid color-mix(in srgb,#8b5cf6 40%,transparent);background:color-mix(in srgb,#8b5cf6 14%,transparent);color:#6d28d9;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
body[data-ds-dark-theme] .kode-rule-custom-tag{color:#e9d5ff}
.kode-rule-custom-tag>button{border:0;background:transparent;color:inherit;cursor:pointer;padding:0 2px;font:inherit;line-height:1;opacity:.75}
.kode-rule-custom-tag>button:hover{opacity:1}
.kode-rule-select,.kode-rule-input{min-height:28px;padding:3px 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.kode-rule-input{flex:1 1 160px;min-width:140px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.kode-rule-select:focus,.kode-rule-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#3d6ff5);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 22%,transparent)}
.kode-avatar-sandbox{display:flex;flex-direction:column;gap:8px}
.kode-avatar-sandbox-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.kode-avatar-sandbox-head>strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-avatar-sandbox-inputs{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-avatar-sandbox-samples{display:flex;flex-wrap:wrap;gap:5px}
.kode-rule-sample-btn{padding:2px 7px;border-radius:5px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;cursor:pointer}
.kode-rule-sample-btn:hover,.kode-rule-sample-btn.is-active{border-color:var(--dsw-alias-state-business-primary,#3d6ff5);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 14%,transparent);color:var(--dsw-alias-label-primary)}
.kode-avatar-sandbox-trace{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:7px 9px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-avatar-sandbox-trace>.kode-config-note{margin:0;font-size:11px}
.kode-norm-stripped{padding:1px 5px;border-radius:4px;background:color-mix(in srgb,#d29922 15%,transparent);color:#9a6700;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;text-decoration:line-through}
body[data-ds-dark-theme] .kode-norm-stripped{color:#e3b341}
.kode-norm-family{padding:1px 6px;border-radius:4px;background:color-mix(in srgb,#3b82f6 16%,transparent);color:#1d4ed8;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;font-weight:600}
body[data-ds-dark-theme] .kode-norm-family{color:#93c5fd}
.kode-avatar-sandbox-result{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-avatar-sandbox-result.is-hit{border-color:color-mix(in srgb,#22c55e 42%,transparent);background:color-mix(in srgb,#22c55e 10%,transparent)}
.kode-avatar-sandbox-result.is-fallback{border-color:color-mix(in srgb,#d29922 36%,transparent);background:color-mix(in srgb,#d29922 9%,transparent)}
.kode-avatar-sandbox-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-avatar-sandbox-copy>strong{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-avatar-sandbox-copy>.kode-config-note{margin:0}
/* Narrow macOS sidebar (~212px): hide collapsed status pills on hover/focus and allow labels to shrink so action buttons never clip. */
.kode-worktrees-section-header:is(:hover,:focus-within) .kode-worktrees-section-status,.kode-bots-section-header:is(:hover,:focus-within) .kode-bots-section-status{display:none}
.kode-worktrees-section-header:is(:hover,:focus-within) .kode-worktrees-section-label,.kode-bots-section-header:is(:hover,:focus-within) .kode-bots-section-label{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.kode-worktrees-section-header:is(:hover,:focus-within) .kode-bots-header-actions,.kode-bots-section-header:is(:hover,:focus-within) .kode-bots-header-actions{gap:2px}
/* Non-nested partner card & rail triggers: full-row button sits underneath visual metadata while PendingBadge and gear remain sibling buttons. */
.kode-bot-row>.kode-bot-open,.kode-bot-item.has-banner>.kode-bot-open{position:absolute;inset:0;z-index:1;width:100%;height:100%;margin:0;padding:0;border:0;border-radius:inherit;background:transparent;cursor:pointer}
.kode-bot-open:focus-visible{outline:none}
.kode-bot-line:has(>.kode-bot-row>.kode-bot-open:focus-visible){outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.kode-bot-row>.kode-bot-avatar-frame,.kode-bot-row>.kode-bot-meta{position:relative;z-index:2;pointer-events:none}
.kode-bot-row .kode-pending-badge{position:relative;z-index:3;pointer-events:auto}
.kode-bot-pin{z-index:4}
.kode-bots-list.is-rail .kode-bot-rail-item>.kode-pending-badge{position:absolute;right:-4px;top:-4px;z-index:3;height:14px;padding:0 4.5px;border-color:transparent;background:var(--dsw-static-amber-500,#f59e0b);color:#1a1203;font-size:9px;font-weight:700;line-height:14px;box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
body[data-ds-dark-theme] .kode-bots-list.is-rail .kode-bot-rail-item>.kode-pending-badge{background:var(--dsw-static-amber-400,#f7ad31);color:#1a1203}
/* In-product lightweight inline confirmations & Worktree sidebar feedback. */
.kode-inline-confirm{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}
.kode-inline-confirm.is-compact{gap:4px;flex-wrap:nowrap}
.kode-inline-confirm-hint{font-size:11px;color:var(--dsw-alias-state-warning-primary,#d97706);white-space:nowrap}
.kode-inline-confirm-btn{display:inline-flex;align-items:center;justify-content:center;height:20px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xs,5px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer}
.kode-inline-confirm-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.kode-inline-confirm-btn.is-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-inline-confirm-btn.is-danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff}
.kode-inline-confirm-btn:disabled{opacity:.5;cursor:default}
.kode-watch-row.is-confirming{flex-wrap:wrap}
.kode-watch-confirm-bar{flex:1 0 100%;box-sizing:border-box}
.kode-wt-sidebar-feedback{display:flex;flex-direction:column;gap:4px;margin:2px 6px 4px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 42%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 9%,transparent);font-size:11.5px;line-height:1.4;color:var(--dsw-alias-label-primary)}
.kode-wt-sidebar-feedback[data-tone=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 42%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 9%,transparent)}
.kode-wt-sidebar-feedback-text{overflow-wrap:anywhere}
.kode-wt-sidebar-feedback-actions{display:flex;align-items:center;justify-content:space-between;gap:6px}
.kode-wt-sidebar-feedback-link{border:0;padding:0;background:transparent;color:var(--dsw-alias-state-business-primary,#3d6ff5);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;text-align:left}
.kode-wt-sidebar-feedback-link:hover{text-decoration:underline}
.kode-wt-sidebar-feedback-dismiss{border:0;padding:0 4px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:1;cursor:pointer}
.kode-wt-sidebar-feedback-dismiss:hover{color:var(--dsw-alias-label-primary)}
/* Touch / no-hover devices: keep hover-revealed sidebar and git row controls accessible. */
@media(hover:none){
  .kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="searchSlot"]:not([class*="searchSlotExpanded"]),.kode-unified-workspaces:not([data-sidebar-rail]) [data-sidebar-workspace-header] [class*="headerActions"]:not([class*="headerActionsHidden"]),.kode-ws-collapse-btn,.kode-bots-header-actions,.kode-worktrees-header-actions,.kode-git-row-actions{opacity:1;pointer-events:auto}
  .kode-bots-collapse-btn,.kode-worktrees-collapse-btn{width:28px;margin-left:0;opacity:1;pointer-events:auto}
  .kode-worktrees-section-status,.kode-bots-section-status{display:none}
  .kode-worktrees-section-label,.kode-bots-section-label{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
  .kode-bots-header-actions{gap:2px}
  .kode-wt-row-trailing-rest{display:none}
  .kode-wt-row-trailing-actions{display:inline-flex}
  .kode-bot-line>.kode-bot-pin{opacity:1;pointer-events:auto}
  .kode-bot-line .kode-bot-time,.kode-bot-line .kode-pin-inline{opacity:0}
}
/* Unified Bot Plugin & SkillHub Center (Proposal B, 1140px). */
.kode-settings-main .kode-settings-page.kode-hub-page{max-width:1140px}
:is(.kode-hub-page,.kode-source-dialog,.kode-agy-mcp-dialog,.kode-bot-cap-overview-group){--kode-mem-purple:#6557d3;--kode-mem-purple-soft:rgba(101,87,211,.10);--kode-mem-cyan:#008978;--kode-mem-cyan-soft:rgba(0,137,120,.10);--kode-mem-rose:#c5516d;--kode-mem-rose-soft:rgba(197,81,109,.10);--kode-mem-blue:#2b6ec7;--kode-mem-blue-soft:rgba(43,110,199,.10);--kode-mem-amber:#b86904;--kode-mem-amber-soft:rgba(201,119,9,.11);--kode-mem-green:#0d9468;--kode-mem-green-soft:rgba(13,148,104,.10);--kode-mem-code-inline-bg:rgba(43,110,199,.085);--kode-mem-code-inline-border:rgba(43,110,199,.18);--kode-mem-code-inline-ink:#1e4b8f;--kode-mem-elevated:var(--dsw-alias-bg-base,#ffffff);--kode-mem-approve-bg:#0d8259;--kode-mem-approve-hover:#0a6e4b}
body[data-ds-dark-theme] :is(.kode-hub-page,.kode-source-dialog,.kode-agy-mcp-dialog,.kode-bot-cap-overview-group){--kode-mem-purple:#ab9aff;--kode-mem-purple-soft:rgba(171,154,255,.15);--kode-mem-cyan:#4dd9bd;--kode-mem-cyan-soft:rgba(77,217,189,.15);--kode-mem-rose:#ff809a;--kode-mem-rose-soft:rgba(255,128,154,.15);--kode-mem-blue:#70b6ff;--kode-mem-blue-soft:rgba(112,182,255,.15);--kode-mem-amber:#ffb859;--kode-mem-amber-soft:rgba(255,184,89,.15);--kode-mem-green:#38c99a;--kode-mem-green-soft:rgba(56,201,154,.14);--kode-mem-code-inline-bg:rgba(112,182,255,.11);--kode-mem-code-inline-border:rgba(112,182,255,.22);--kode-mem-code-inline-ink:#b9d7ff;--kode-mem-elevated:var(--dsw-alias-bg-layer-2,#1e2433);--kode-mem-approve-bg:#147a55;--kode-mem-approve-hover:#188c62}
.kode-hub-page{container-type:inline-size;width:100%;min-width:0}
.kode-hub-page>.kode-settings-brand{position:relative;display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.kode-hub-page .kode-settings-brand-avatar{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 16%,transparent),var(--kode-mem-purple-soft));border:1px solid var(--dsw-alias-border-l2)}
.kode-hub-page .kode-settings-brand-meta{flex:1 1 220px;min-width:0;gap:1px}
.kode-hub-page .kode-settings-brand-meta h2{margin:0;font-size:15.5px;font-weight:700;line-height:1.3;letter-spacing:-.015em}
.kode-hub-subtitle{margin:0;font-size:11.5px;line-height:1.4;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-hub-brand-controls{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-inline-start:auto;flex-wrap:wrap}
.kode-hub-host-picker{width:136px;max-width:100%}
.kode-hub-host-picker .kode-field{margin:0}
.kode-hub-host-picker select{height:28px;min-height:28px;font-size:12px;padding-block:0}
.kode-hub-page :is(.kode-hub-rules-btn,.kode-hub-refresh-btn){height:28px;min-height:28px;padding:0 9px;gap:5px;font-size:12px}
.kode-memory-status-dot[data-tone=warn]{background:var(--kode-mem-amber);box-shadow:0 0 0 2.5px var(--kode-mem-amber-soft)}
.kode-hub-sync-capsule{display:inline-flex;align-items:center;height:28px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);overflow:hidden;max-width:100%}
.kode-hub-sync-capsule[data-state=warn]{border-color:color-mix(in srgb,var(--kode-mem-amber) 48%,transparent);background:var(--kode-mem-amber-soft)}
.kode-hub-sync-capsule[data-state=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.kode-hub-sync-capsule-main{display:inline-flex;align-items:center;gap:6px;height:100%;padding:0 8px 0 9px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;white-space:nowrap;cursor:pointer}
.kode-hub-sync-capsule-main:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-hub-sync-capsule[data-state=warn] .kode-hub-sync-capsule-main{color:var(--kode-mem-amber);font-weight:600}
.kode-hub-sync-capsule[data-state=error] .kode-hub-sync-capsule-main{color:var(--dsw-alias-state-error-primary);font-weight:600}
.kode-hub-sync-capsule-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:100%;border:0;border-left:1px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-hub-sync-capsule-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-hub-sync-capsule-btn:disabled{opacity:.48;cursor:not-allowed}
.kode-hub-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:10px;padding-bottom:9px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-hub-toolbar>.kode-settings-nav{margin:0;display:inline-flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-settings-card-fill)}
.kode-hub-toolbar>.kode-settings-nav button{min-height:28px;padding:3px 10px;border:0;border-radius:6px;font-size:12.5px;display:inline-flex;align-items:center;gap:5px}
.kode-hub-toolbar>.kode-settings-nav button[aria-current=page]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 3px rgba(16,28,53,.12)}
.kode-nav-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:17px;padding:0 5px;border-radius:999px;font-size:10.5px;font-weight:650;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.kode-hub-toolbar>.kode-settings-nav button[aria-current=page] .kode-nav-count{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary)}
.kode-hub-partner-pill{display:inline-flex;align-items:center;gap:5px;height:24px;min-height:24px;padding:0 8px 0 4px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;white-space:nowrap;cursor:pointer;transition:border-color 120ms ease,background-color 120ms ease,color 120ms ease,box-shadow 120ms ease}
.kode-hub-partner-pill.is-text-only{padding:0 9px}
.kode-hub-partner-pill:hover{border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-hub-partner-pill[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);font-weight:600}
.kode-hub-partner-name,.kode-hub-partner-tray-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-hub-partner-name{max-width:96px}
.kode-hub-partner-tray-name{flex:1;min-width:0}
.kode-hub-chip-count{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;font-variant-numeric:tabular-nums;padding:0 4px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary)}
.kode-hub-partner-pill[aria-pressed=true] .kode-hub-chip-count{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent);color:var(--dsw-alias-state-business-primary)}
.kode-hub-page .kode-settings-section{gap:10px}
.kode-hub-context-bar{margin-bottom:2px}
.kode-hub-context-metrics .kode-memory-queue-metric[data-err=true] strong{color:var(--dsw-alias-state-error-primary)}
.kode-hub-context-right{gap:6px}
.kode-hub-compact-search{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);width:196px;max-width:100%;min-width:120px;box-sizing:border-box}
.kode-hub-compact-search:focus-within{border-color:var(--dsw-alias-state-business-primary)}
.kode-hub-compact-search>svg{flex:none;color:var(--dsw-alias-label-tertiary)}
.kode-hub-compact-search input{border:0;background:transparent;width:100%;min-width:0;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);outline:none}
.kode-hub-compact-search input::placeholder{color:var(--dsw-alias-label-tertiary)}
.kode-hub-market-search-form{width:270px;padding:0 4px 0 9px;height:30px}
.kode-hub-switch{position:relative;display:inline-flex;align-items:center;flex:none;width:36px;min-width:36px;height:20px;min-height:20px;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease}
.kode-hub-switch::before{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgb(0 0 0/.28);transition:transform 160ms ease}
.kode-hub-switch[aria-checked="true"]{background:var(--dsw-alias-state-business-primary);border-color:transparent}
.kode-hub-switch[aria-checked="true"]::before{transform:translateX(16px)}
.kode-hub-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.kode-hub-switch:disabled{opacity:.45;cursor:not-allowed}
.kode-hub-filter-bar{display:flex;flex-direction:column;gap:10px;margin-bottom:12px}
.kode-hub-filter-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-hub-mono-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:1px 6px;border-radius:5px;background:var(--kode-mem-code-inline-bg);border:1px solid var(--kode-mem-code-inline-border);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;line-height:17px;color:var(--kode-mem-code-inline-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-hub-mono-pill.is-muted{background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.kode-cap-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
.kode-cap-card{position:relative;display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill);transition:border-color 140ms ease,box-shadow 140ms ease,opacity 140ms ease;min-width:0;overflow:visible}
.kode-cap-card::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:var(--dsw-alias-state-business-primary);pointer-events:none}
.kode-cap-card[data-accent=global]::before{background:var(--kode-mem-green)}
.kode-cap-card[data-accent=bots]::before{background:var(--kode-mem-blue)}
.kode-cap-card[data-accent=skill]::before{background:var(--kode-mem-cyan)}
.kode-cap-card[data-accent=warn]::before{background:var(--kode-mem-amber)}
.kode-cap-card[data-accent=error]::before{background:var(--dsw-alias-state-error-primary)}
.kode-cap-card[data-accent=disabled]::before{background:var(--dsw-alias-label-tertiary)}
.kode-cap-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 22%,var(--dsw-alias-border-l2))}
.kode-cap-card[data-scope="disabled"]{opacity:.74}
.kode-cap-card[data-alert=warn]{border-color:color-mix(in srgb,var(--kode-mem-amber) 45%,var(--dsw-alias-border-l2))}
.kode-cap-card[data-alert=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l2))}
.kode-cap-card[data-span="true"]{grid-column:1/-1}
.kode-cap-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px 10px;flex-wrap:wrap;padding:10px 14px 8px 16px;border-bottom:1px solid var(--dsw-alias-border-l3)}
.kode-cap-head-left{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.kode-cap-head-right{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-inline-start:auto}
.kode-cap-glyph{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:7px;flex:none;font-weight:700;font-size:11px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-state-business-primary)}
.kode-cap-glyph.is-skill{background:var(--kode-mem-cyan-soft);color:var(--kode-mem-cyan);border-color:color-mix(in srgb,var(--kode-mem-cyan) 30%,transparent)}
.kode-cap-icon{display:inline-grid;place-items:center;width:32px;height:32px;border-radius:8px;flex:none;font-weight:700;font-size:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary)}
.kode-cap-icon.is-compact{width:26px;height:26px;font-size:11px;border-radius:7px}
.kode-cap-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.kode-cap-name{font-size:14px;font-weight:650;color:var(--dsw-alias-label-primary);letter-spacing:-.01em;overflow-wrap:anywhere}
.kode-cap-card-stage{display:flex;flex-direction:column;gap:9px;padding:11px 14px 10px 16px;min-width:0}
.kode-cap-desc{margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary);line-height:1.54;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.kode-hub-rails .kode-hub-rail-row{grid-template-columns:52px minmax(0,1fr);gap:5px 10px;align-items:flex-start;padding:7px 10px 7px 9px}
.kode-hub-rail-row[data-rail=contents]{border-left-color:var(--kode-mem-purple)}
.kode-hub-rail-row[data-rail=scope]{border-left-color:var(--kode-mem-blue)}
.kode-hub-rail-row[data-rail=global]{border-left-color:var(--kode-mem-green)}
.kode-hub-rail-pill{display:inline-flex;align-items:center;justify-content:center;padding:1px 6px;border-radius:5px;font-size:10.5px;font-weight:650;line-height:17px;white-space:nowrap;width:fit-content;margin-top:1px}
.kode-hub-rail-pill.is-purple{background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple)}
.kode-hub-rail-pill.is-blue{background:var(--kode-mem-blue-soft);color:var(--kode-mem-blue)}
.kode-hub-rail-pill.is-green{background:var(--kode-mem-green-soft);color:var(--kode-mem-green)}
.kode-hub-rail-content{display:flex;align-items:flex-start;justify-content:space-between;gap:6px 10px;flex-wrap:nowrap;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kode-hub-rail-pills{display:flex;align-items:center;gap:5px 6px;flex-wrap:wrap;flex:1 1 0;min-width:0}
.kode-hub-rail-toggle{flex:none;align-self:flex-start;border:0;background:transparent;padding:1px 6px;border-radius:5px;font:inherit;font-size:11px;line-height:19px;color:var(--dsw-alias-label-tertiary);cursor:pointer;white-space:nowrap}
.kode-hub-rail-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-hub-scope-global-text{color:var(--kode-mem-green);font-weight:550}
.kode-hub-scope-bots-text{color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}
.kode-hub-scope-disabled-text{color:var(--dsw-alias-label-tertiary)}
.kode-hub-av-stack{display:inline-flex;align-items:center;flex:none}
.kode-hub-av-stack>*+*{margin-left:-5px}
.kode-hub-inherit-pill{flex:none;align-self:flex-start;display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:550;line-height:17px;white-space:nowrap;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary)}
.kode-hub-inherit-pill.is-on{border-color:color-mix(in srgb,var(--kode-mem-purple) 36%,transparent);background:var(--kode-mem-purple-soft);color:var(--kode-mem-purple)}
.kode-hub-inline-drawer{display:flex;flex-direction:column;gap:9px;padding:10px 12px;border-radius:9px;border:1px dashed var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-base);font-size:12px}
.kode-hub-inline-drawer.is-detail{border-style:solid;border-color:var(--dsw-alias-border-l2)}
.kode-hub-inline-drawer.is-scope .kode-cap-scope-zone{padding:0;border-top:0;background:transparent;border-radius:0}
.kode-hub-detail-kv-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px}
.kode-hub-detail-block{display:flex;flex-direction:column;gap:5px;min-width:0}
.kode-hub-detail-block-title{font-size:11px;font-weight:650;color:var(--dsw-alias-label-tertiary)}
.kode-hub-detail-chips{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.kode-cap-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:8px 14px 10px 16px;border-top:1px solid var(--dsw-alias-border-l3);margin-top:auto}
.kode-cap-foot-meta{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);min-width:0}
.kode-cap-foot-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-inline-start:auto}
.kode-hub-page .kode-memory-approve-btn{--dsw-alias-button-primary-fill:var(--kode-mem-approve-bg);--dsw-alias-button-primary-hover:var(--kode-mem-approve-hover);background:var(--kode-mem-approve-bg);border-color:var(--kode-mem-approve-bg);color:#fff}
.kode-hub-page .kode-memory-approve-btn:hover:not(:disabled){background:var(--kode-mem-approve-hover);border-color:var(--kode-mem-approve-hover)}
.kode-cap-scope-zone{display:flex;flex-direction:column;gap:10px;padding:12px 16px 14px;border-top:.5px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 42%,transparent);border-radius:0 0 12px 12px}
.kode-cap-scope-top{display:flex;align-items:center;justify-content:space-between;gap:10px 14px;flex-wrap:wrap}
.kode-scope-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kode-scope-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);font-weight:600;white-space:nowrap}
.kode-inherit-toggle-wrap{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-width:0;flex-wrap:wrap;padding:4px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-border-l2);font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-inherit-toggle-wrap strong{color:var(--dsw-alias-label-primary);font-weight:500}
.kode-inherit-state-text{font-size:11px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-inherit-toggle-wrap[data-on="true"] .kode-inherit-state-text{color:var(--dsw-alias-state-business-primary)}
.kode-bot-pills-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-bot-scope-pill{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:2px 9px 2px 4px;border-radius:999px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease;border:1px dashed var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:transparent;color:var(--dsw-alias-label-secondary)}
.kode-bot-scope-pill:hover:not(:disabled){border-style:solid;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-bot-scope-pill[aria-checked="true"]{border:1px solid var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-label-primary)}
.kode-bot-scope-pill[aria-checked="true"] .kode-bot-pill-mark{color:var(--dsw-alias-state-business-primary)}
.kode-bot-scope-pill[data-inherited="true"]{border:1px solid color-mix(in srgb,var(--kode-mem-green) 36%,transparent);background:var(--kode-mem-green-soft);color:var(--kode-mem-green);cursor:default}
.kode-bot-scope-pill[data-error="true"]{border:1px solid var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}
.kode-bot-scope-pill[data-busy="true"]{opacity:.78;cursor:wait}
.kode-bot-scope-pill:disabled{opacity:.48;cursor:not-allowed}
.kode-bot-pill-mark{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-tertiary)}
.kode-bot-pill-err{font-size:11px;color:var(--dsw-alias-state-error-primary)}
.kode-cap-conflicts{display:flex;flex-direction:column;gap:8px}
.kode-inline-alert{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:7px 11px;border-radius:9px;font-size:12px;line-height:1.48}
.kode-inline-alert-copy{display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1 1 220px}
.kode-inline-alert-icon{flex:none}
.kode-inline-alert-warn{border:1px solid color-mix(in srgb,var(--kode-mem-amber) 42%,transparent);background:var(--kode-mem-amber-soft);color:var(--dsw-alias-label-primary)}
.kode-inline-alert-warn .kode-inline-alert-icon{color:var(--kode-mem-amber)}
.kode-inline-alert-error{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 11%,transparent);color:var(--dsw-alias-state-error-primary)}
.kode-hub-legacy-banner{margin-bottom:10px}
.kode-hub-legacy-inline{display:inline-flex;align-items:center;gap:6px}
.kode-hub-inline-confirm{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:8px 11px;border-radius:9px;border:1px solid color-mix(in srgb,var(--kode-mem-amber) 45%,transparent);background:var(--kode-mem-amber-soft);font-size:12px;color:var(--dsw-alias-label-primary)}
.kode-inline-confirm-actions{display:inline-flex;align-items:center;gap:6px;flex:none;margin-inline-start:auto}
.kode-hub-reload-notice{display:flex;align-items:center;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;margin-bottom:10px}
.kode-hub-reload-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 240px}
.kode-hub-reload-actions{display:flex;align-items:center;gap:8px;flex:none}
.kode-hub-mcp-badge{border:1px solid color-mix(in srgb,var(--kode-mem-amber) 42%,transparent);background:var(--kode-mem-amber-soft);color:var(--kode-mem-amber);border-radius:999px;padding:1px 8px;font:inherit;font-size:11px;font-weight:600;line-height:18px;cursor:pointer;white-space:nowrap}
.kode-hub-mcp-badge:hover{filter:brightness(1.06)}
.kode-hub-link-btn{border:0;background:none;padding:0;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:11px;cursor:pointer}
.kode-hub-link-btn:hover{text-decoration:underline}
.kode-hub-notice{margin:0 0 10px}
.kode-hub-empty-state{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:20px 18px;border-radius:12px;border:1px dashed var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-settings-card-fill)}
.kode-hub-empty-state strong{font-size:13.5px;color:var(--dsw-alias-label-primary)}
.kode-hub-empty-state p{margin:0}
.kode-hub-empty-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
.kode-matrix-wrap{overflow-x:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill)}
.kode-matrix-table{width:100%;border-collapse:collapse;min-width:680px}
.kode-matrix-table th,.kode-matrix-table td{padding:9px 10px;text-align:center;border-bottom:1px solid var(--dsw-alias-border-l3);font-size:12px;vertical-align:middle}
.kode-matrix-table tr:last-child td{border-bottom:0}
.kode-matrix-table th{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-weight:600;font-size:11px;white-space:nowrap}
.kode-matrix-subhead{font-weight:400;opacity:.75}
.kode-matrix-table th:first-child,.kode-matrix-table td:first-child{position:sticky;left:0;z-index:2;text-align:left;padding-left:14px;min-width:220px;background:var(--dsw-alias-settings-card-fill);border-right:1px solid var(--dsw-alias-border-l2)}
.kode-matrix-table th:first-child{z-index:3;background:var(--dsw-alias-bg-module-platform)}
.kode-matrix-col-bot{display:inline-flex;flex-direction:column;align-items:center;gap:4px}
.kode-matrix-cap-cell{display:flex;align-items:center;gap:9px;min-width:0}
.kode-matrix-cap-info{min-width:0}
.kode-matrix-cap-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-matrix-cell-btn{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.kode-matrix-cell-btn:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-matrix-cell-btn[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-primary);color:#fff}
.kode-matrix-cell-btn[data-global="true"]{border-color:var(--kode-mem-green);background:var(--kode-mem-green);color:#fff}
.kode-matrix-cell-btn:disabled{opacity:.45;cursor:not-allowed}
.kode-matrix-inherited-dot{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;font-size:11px;background:var(--kode-mem-green-soft);color:var(--kode-mem-green)}
.kode-matrix-inherited-btn{display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;cursor:pointer;border-radius:999px}
.kode-matrix-inherited-btn:hover:not(:disabled) .kode-matrix-inherited-dot{box-shadow:0 0 0 1px var(--dsw-alias-state-business-primary)}
.kode-matrix-inherited-btn:disabled{opacity:.45;cursor:not-allowed}
.kode-matrix-footnote{margin-top:8px}
.kode-skill-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px}
.kode-skill-market-card{position:relative;display:flex;flex-direction:column;gap:8px;padding:12px 14px 11px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill);transition:border-color 140ms ease;min-width:0}
.kode-skill-market-card::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:var(--kode-mem-cyan);pointer-events:none}
.kode-skill-market-card[data-installed="true"]::before{background:var(--kode-mem-green)}
.kode-skill-market-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 22%,var(--dsw-alias-border-l2))}
.kode-skill-market-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.kode-skill-market-title-group{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.kode-skill-market-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.kode-skill-market-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:7px;border-top:1px solid var(--dsw-alias-border-l3);font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:auto}
.kode-popover-anchor{position:relative;flex:none;max-width:100%}
.kode-scope-popover{position:absolute;right:0;top:calc(100% + 6px);z-index:40;width:310px;padding:12px;border-radius:12px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-settings-card-fill));border:.5px solid var(--dsw-alias-border-l2);box-shadow:0 16px 40px rgb(0 0 0/.38);display:flex;flex-direction:column;gap:10px}
.kode-hub-page .kode-scope-popover{width:min(310px,calc(100cqw - 24px));max-width:calc(100vw - 24px);box-sizing:border-box;background:var(--kode-mem-elevated,var(--dsw-alias-bg-surface-l1));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));box-shadow:0 14px 36px rgba(16,28,53,.20)}
body[data-ds-dark-theme] .kode-hub-page .kode-scope-popover{box-shadow:0 16px 40px rgba(0,0,0,.52)}
.kode-scope-popover-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding-bottom:7px;border-bottom:1px solid var(--dsw-alias-border-l3)}
.kode-scope-popover-title{display:flex;flex-direction:column;gap:1px;min-width:0}
.kode-scope-popover-title strong{font-size:12.5px;font-weight:650;color:var(--dsw-alias-label-primary)}
.kode-scope-popover-sub{margin:0;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-scope-popover-close{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:4px;border-radius:6px;display:inline-flex;flex:none}
.kode-scope-popover-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-scope-popover-radios{display:flex;flex-direction:column;gap:6px}
.kode-pop-radio{display:flex;align-items:flex-start;gap:9px;width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;text-align:left;cursor:pointer;font:inherit;color:inherit;transition:border-color 120ms ease,background-color 120ms ease}
.kode-pop-radio:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-pop-radio[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 11%,transparent)}
.kode-pop-radio[data-tone="global"][aria-checked="true"]{border-color:var(--kode-mem-green);background:var(--kode-mem-green-soft)}
.kode-pop-radio[data-tone="global"][aria-checked="true"] .kode-radio-dot{border-color:var(--kode-mem-green)}
.kode-pop-radio[data-tone="global"][aria-checked="true"] .kode-radio-dot::after{background:var(--kode-mem-green)}
.kode-pop-radio-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.kode-pop-radio-copy strong{font-size:12px}
.kode-pop-radio-copy .kode-config-note{margin:0;font-size:11px;line-height:1.45}
.kode-radio-dot{width:14px;height:14px;margin-top:2px;border-radius:50%;border:1.5px solid var(--dsw-alias-border-l1);flex:none;position:relative}
.kode-pop-radio[aria-checked="true"] .kode-radio-dot{border-color:var(--dsw-alias-state-business-primary)}
.kode-pop-radio[aria-checked="true"] .kode-radio-dot::after{content:"";position:absolute;inset:3px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
.kode-pop-bot-list{display:flex;flex-direction:column;gap:4px;max-height:196px;overflow-y:auto;padding-right:2px}
.kode-pop-bot-row{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border-radius:6px;border:1px solid transparent;background:transparent;cursor:pointer;text-align:left;font:inherit;font-size:12px;color:inherit}
.kode-pop-bot-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-pop-bot-row[aria-checked="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}
.kode-pop-bot-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-custom-check{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:4px;border:1px solid var(--dsw-alias-border-l1);flex:none}
.kode-pop-bot-row[aria-checked="true"] .kode-custom-check{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:#fff}
.kode-scope-popover-inherit{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l3);font-size:12px}
.kode-scope-popover-foot{display:flex;justify-content:flex-end;gap:6px;padding-top:4px;flex-wrap:wrap}
.kode-hub-pop-list{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto}
.kode-hub-pop-source-row{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l3)}
.kode-hub-pop-source-row>.kode-memory-status-dot{margin-top:5px}
.kode-hub-pop-source-copy{display:flex;flex-direction:column;gap:1px;min-width:0}
.kode-hub-pop-source-copy strong{font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-hub-pop-source-copy .kode-config-note,.kode-hub-pop-note{margin:0;font-size:11px;line-height:1.45}
.kode-hub-pop-source-row[data-state=error] .kode-config-note{color:var(--dsw-alias-state-error-primary)}
.kode-hub-rules-list{margin:0;padding-left:16px;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.kode-hub-rules-list strong{color:var(--dsw-alias-label-primary)}
/* Embedded Sources Tab & Soft Danger Button */
.kode-source-actions .kode-source-remove:not(.is-confirm){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 11%,transparent);color:var(--dsw-alias-state-error-primary)}
.kode-source-actions .kode-source-remove:not(.is-confirm):hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 20%,transparent)}
.kode-hub-embedded{display:flex;flex-direction:column;gap:10px}
.kode-hub-embedded .kode-hub-sources-card{border:0;background:transparent;padding:0}
.kode-hub-embedded .kode-hub-sources-card>.kode-agent-rows{display:flex;flex-direction:column;gap:10px}
.kode-hub-embedded .kode-hub-sources-card>.kode-agent-rows>.kode-source-card{position:relative;padding:12px 14px 12px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill);gap:8px}
.kode-hub-embedded .kode-hub-sources-card>.kode-agent-rows>.kode-source-card::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:var(--kode-mem-green);pointer-events:none}
.kode-hub-embedded .kode-source-card[data-state=warn]::before{background:var(--kode-mem-amber)}
.kode-hub-embedded .kode-source-card[data-state=error]::before{background:var(--dsw-alias-state-error-primary)}
.kode-hub-embedded .kode-source-card[data-state=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l2))}
.kode-source-name-row{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-source-meta-rich{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
/* Unified Plugin / Source / Agy Terminal Modals */
.kode-hub-dialog-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;width:100%}
.kode-agy-mcp-foot-note{margin:0 auto 0 0;font-size:11.5px}
.kode-source-preview-header{padding:11px 13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-source-preview-header-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.kode-source-preview-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-source-scope-box{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.kode-source-scope-box>p{margin:0;flex:1 1 240px}
.kode-agy-mcp-banner{display:flex;flex-direction:column;gap:6px;padding:10px 12px;margin-bottom:10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);border-left:3px solid var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-module-platform)}
.kode-agy-mcp-banner[data-state=ok]{border-left-color:var(--kode-mem-green)}
.kode-agy-mcp-banner[data-state=error]{border-left-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,var(--dsw-alias-bg-module-platform))}
.kode-agy-mcp-banner[data-state=idle]{border-left-color:var(--dsw-alias-label-tertiary)}
.kode-agy-mcp-banner>.kode-config-note{margin:0;line-height:1.5}
.kode-agy-mcp-status-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12.5px;color:var(--dsw-alias-label-primary)}
.kode-agy-mcp-terminal-frame{padding:4px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:#14161b}
.kode-agy-mcp-tip{margin:8px 0 0}
/* Hub Container Queries (1140 / 820 / 460px) */
@container (max-width:820px){
  .kode-hub-subtitle,.kode-hub-partner-label,.kode-hub-hide-md{display:none}
  .kode-hub-partner-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
}
@container (max-width:720px){
  .kode-cap-grid,.kode-skill-grid{grid-template-columns:minmax(0,1fr)}
}
@container (max-width:520px){
  .kode-hub-refresh-label{display:none}
  .kode-hub-brand-controls,.kode-hub-partner-inline,.kode-hub-context-right{width:100%;justify-content:flex-start;margin-inline-start:0}
  .kode-hub-compact-search,.kode-hub-market-search-form{flex:1 1 140px;width:auto}
  .kode-hub-pop-anchor{position:static}
  .kode-hub-page>.kode-settings-brand .kode-hub-pop{left:0;right:0;width:auto;max-width:100%}
  .kode-hub-detail-kv-grid{grid-template-columns:minmax(0,1fr)}
  .kode-skill-market-card .kode-popover-anchor{position:static}
  .kode-skill-market-card .kode-hub-install-popover{left:12px;right:12px;top:auto;width:auto;max-width:none;margin-top:8px}
}
@container (max-width:440px){
  .kode-hub-rails .kode-hub-rail-row{grid-template-columns:minmax(0,1fr);gap:4px}
  .kode-hub-rail-content{flex-wrap:wrap}
}
@container (max-width:360px){
  .kode-hub-partner-grid{grid-template-columns:minmax(0,1fr)}
}
.kode-bot-cap-overview-card .kode-bot-memory-stat[data-warn=true] .kode-bot-cap-mcp-val{color:var(--kode-mem-amber)}
.kode-bot-plugin-row{align-items:flex-start}
.kode-bot-plugin-actions{display:flex;align-items:center;gap:10px;flex:none}
.kode-bot-plugin-inherit-row{display:inline-flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap}
.kode-bot-plugin-picker{border-style:dashed;margin-bottom:4px}
.kode-bot-plugin-picker-list{display:flex;flex-direction:column;gap:8px}
.kode-bot-plugin-picker-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform)}
.kode-bot-cap-mcp-val{font-size:15px}
.kode-bot-plugin-chip.is-exclusive{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}
.kode-queue-lead{display:grid;flex:none;place-items:center;width:16px;height:16px;--kode-badge-seam:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1))}
.kode-queue-lead>.kode-relay-icon{color:var(--dsw-alias-label-secondary)}
.kode-queue-preview{flex:1 1 auto;min-width:0;display:flex;align-items:center}
.kode-queue-summary{display:flex;align-items:center;gap:8px;min-width:0;width:100%;font:var(--dsw-font-xs-13);font-family:Inter,var(--dsw-font-family);color:var(--dsw-alias-label-primary-dimmed)}
.kode-queue-source{flex:0 1 auto;max-width:min(160px,36%);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:var(--dsw-radius-xs,4px);background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 10%,transparent);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px}
.kode-queue-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary-dimmed)}
[data-queue-dock] button.kode-queue-action-disabled,[data-queue-dock] button.kode-queue-action-disabled:disabled{color:var(--dsw-alias-label-tertiary);opacity:.38;cursor:not-allowed;background:transparent}
[data-queue-dock] button.kode-queue-action-disabled:hover{background:transparent}
/* Match the Chat action row's 28px controls and glyph axis; the quote preview
   itself is capped and ellipsized by the official QuotePreview CSS. */
.kode-quote-reply-action{display:inline-flex;align-items:center;justify-content:center;flex:none;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));box-sizing:border-box;padding:6px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.kode-quote-reply-action>svg{flex:none;width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}
[data-clock=end] .kode-quote-reply-action>svg{width:calc(17px + var(--dsh-content-font-delta,0px));height:calc(17px + var(--dsh-content-font-delta,0px))}
@media(hover:hover){.kode-quote-reply-action:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.kode-quote-reply-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
@media(max-width:600px){[data-quote-preview]{max-width:min(72%,220px)}}
/* ── Delegation Bot Target + Floating Popover (0px layout push) ── */
.kode-del-list-card,.kode-del-list-card>.kode-agent-rows,.kode-del-list-card>.kode-agent-rows>.kode-agent-row,.kode-del-editor{overflow:visible}
.kode-del-editor{position:relative;container-type:inline-size;border:0;border-left:3px solid var(--dsw-alias-state-business-primary,#3b71e8);border-radius:0 var(--dsw-radius-md,8px) var(--dsw-radius-md,8px) 0;background:var(--dsw-alias-bg-module-platform);padding:14px 16px;box-sizing:border-box;min-width:0;--kode-del-bot:#7c3aed;--kode-del-bot-soft:rgba(124,58,237,.10);--kode-del-bot-border:rgba(124,58,237,.35);--kode-del-bot-ink:#5b21b6;--kode-del-popover-bg:var(--dsw-alias-bg-layer-1,var(--dsw-alias-settings-card-fill,#ffffff));--kode-del-popover-shadow:0 18px 38px rgba(15,23,42,.18),0 4px 10px rgba(15,23,42,.08),0 0 0 1px rgba(15,23,42,.10)}
body[data-ds-dark-theme] .kode-del-editor{--kode-del-bot:#a78bfa;--kode-del-bot-soft:rgba(167,139,250,.18);--kode-del-bot-border:rgba(167,139,250,.44);--kode-del-bot-ink:#d8c8ff;--kode-del-popover-bg:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill,#1c2232));--kode-del-popover-shadow:0 18px 42px rgba(0,0,0,.62),0 4px 12px rgba(0,0,0,.36),0 0 0 1px rgba(255,255,255,.11)}
.kode-del-editor>.kode-config-form{display:flex;flex-direction:column;gap:12px;min-width:0}
.kode-del-editor>.kode-config-form .kode-field.kode-del-field{display:flex;flex-direction:column;gap:5px;margin:0;min-width:0}
.kode-del-field-label{display:flex!important;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary)}
.kode-del-field-label>.kode-config-note{margin:0;font-weight:400}
.kode-del-field select{width:100%;min-width:0;min-height:36px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-label-primary);padding:7px 10px;font:inherit;font-size:13px;line-height:20px}
.kode-del-field select:focus-visible{outline:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 45%,transparent)}
.kode-del-panel{display:flex;flex-direction:column;gap:11px;min-width:0}
.kode-del-field-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;min-width:0}
.kode-del-field-grid-4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;min-width:0}
/* Segmented target switcher & effort control */
.kode-segmented.kode-del-segmented-full{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%;box-sizing:border-box;padding:3px;gap:2px;border-radius:9px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-module-platform));border:.5px solid var(--dsw-alias-border-l2)}
.kode-segmented.kode-del-segmented-full>button{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 10px;border-radius:6px;font-size:12.5px;font-weight:500;white-space:nowrap;transition:background 140ms ease,color 140ms ease}
.kode-segmented.kode-del-segmented-full>button:hover:not([aria-checked=true]):not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-segmented.kode-del-segmented-full>button[data-kind=agent][aria-checked=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 16%,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 0 0 .5px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 42%,transparent)}
.kode-segmented.kode-del-segmented-full>button[data-kind=bot][aria-checked=true]{background:color-mix(in srgb,var(--kode-del-bot) 16%,var(--dsw-alias-settings-card-fill));color:var(--kode-del-bot-ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 0 0 .5px var(--kode-del-bot-border)}
.kode-segmented.kode-del-effort-seg{display:grid;grid-template-columns:repeat(var(--kode-del-effort-cols,4),minmax(0,1fr));width:100%;box-sizing:border-box;padding:3px;gap:2px;border-radius:8px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-module-platform));border:.5px solid var(--dsw-alias-border-l2)}
.kode-segmented.kode-del-effort-seg>button{padding:5px 6px;border-radius:6px;font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-segmented.kode-del-effort-seg>button[aria-checked=true]{background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 0 0 .5px var(--dsw-alias-border-l1)}
.kode-segmented.kode-del-effort-seg>button:disabled{opacity:.5;cursor:not-allowed}
/* True Floating Popover (position: absolute; z-index: 65; 0px push) */
.kode-del-popover-anchor{position:relative;min-width:0}
.kode-del-select-trigger{width:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 11px;min-height:36px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:border-color 120ms ease,box-shadow 120ms ease}
.kode-del-select-trigger:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 46%,var(--dsw-alias-border-l1))}
.kode-del-select-trigger.is-bot:hover:not(:disabled){border-color:var(--kode-del-bot-border)}
.kode-del-select-trigger[aria-expanded=true]{border-color:var(--dsw-alias-state-business-primary,#3b71e8);box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 30%,transparent)}
.kode-del-select-trigger.is-bot[aria-expanded=true]{border-color:var(--kode-del-bot);box-shadow:0 0 0 1px color-mix(in srgb,var(--kode-del-bot) 30%,transparent)}
.kode-del-select-trigger.is-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f85149) 62%,transparent)}
.kode-del-select-trigger:disabled{opacity:.55;cursor:not-allowed}
.kode-del-select-trigger-left{display:flex;align-items:center;gap:9px;min-width:0;flex:1}
.kode-del-select-trigger-copy{display:flex;align-items:baseline;gap:7px;min-width:0;flex:1;overflow:hidden}
.kode-del-select-trigger-copy>strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-del-select-trigger-copy>span{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-del-select-trigger-copy.is-placeholder>span{font-size:13px;color:var(--dsw-alias-label-tertiary)}
.kode-del-select-caret{color:var(--dsw-alias-label-tertiary);font-size:11px;flex:none;transition:transform 140ms ease}
.kode-del-select-trigger[aria-expanded=true] .kode-del-select-caret{transform:rotate(180deg)}
.kode-del-floating-popover{position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:65;border-radius:var(--dsw-radius-lg,12px);border:.5px solid var(--dsw-alias-border-l1);background:var(--kode-del-popover-bg);box-shadow:var(--kode-del-popover-shadow);overflow:hidden;animation:kode-del-pop-in 120ms ease-out}
.kode-del-floating-popover.is-flipped{top:auto;bottom:calc(100% + 6px);animation-name:kode-del-pop-in-up}
@keyframes kode-del-pop-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}
@keyframes kode-del-pop-in-up{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
.kode-del-popover-search{padding:8px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 60%,var(--kode-del-popover-bg))}
.kode-del-editor .kode-del-popover-search>input{width:100%;box-sizing:border-box;padding:5px 9px;border-radius:var(--dsw-radius-sm,6px);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px}
.kode-del-popover-list{display:flex;flex-direction:column;padding:4px;max-height:232px;overflow-y:auto}
.kode-del-popover-option{width:100%;box-sizing:border-box;border:0;background:transparent;color:inherit;font:inherit;padding:7px 9px;border-radius:var(--dsw-radius-md,8px);display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;min-width:0;cursor:pointer}
.kode-del-popover-option:hover:not(:disabled),.kode-del-popover-option.is-active:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-del-popover-option.is-active:not(:disabled){outline:1.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 55%,transparent);outline-offset:-1.5px}
.kode-del-popover-option.is-bot.is-active:not(:disabled){outline-color:color-mix(in srgb,var(--kode-del-bot) 60%,transparent)}
.kode-del-popover-option[aria-selected=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 14%,var(--kode-del-popover-bg))}
.kode-del-popover-option.is-bot[aria-selected=true]{background:color-mix(in srgb,var(--kode-del-bot) 15%,var(--kode-del-popover-bg))}
.kode-del-popover-option:disabled{opacity:.48;cursor:not-allowed}
.kode-del-popover-option-left{display:flex;align-items:center;gap:9px;min-width:0;flex:1}
.kode-del-popover-option-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.kode-del-popover-option-name{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);min-width:0}
.kode-del-popover-option-name>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-del-popover-option-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-del-popover-option-right{display:inline-flex;align-items:center;gap:6px;flex:none}
.kode-del-opt-check{color:var(--dsw-alias-state-business-primary,#3b71e8);font-weight:700;font-size:12px}
.kode-del-popover-option.is-bot .kode-del-opt-check{color:var(--kode-del-bot)}
.kode-del-popover-empty{padding:12px 10px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
/* Circular partner avatar & agent avatar with status dot */
.kode-del-av-wrap{position:relative;display:inline-flex;flex:none;line-height:0}
.kode-del-av{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;overflow:hidden;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l2)}
.kode-del-av.is-bot{border-radius:50%;corner-shape:round;border:1.5px solid rgba(124,58,237,.35)}
body[data-ds-dark-theme] .kode-del-av.is-bot{border-color:rgba(167,139,250,.44)}
.kode-del-av.is-agent{border-radius:7px}
.kode-del-av.is-24{width:24px;height:24px}
.kode-del-av.is-28{width:28px;height:28px}
.kode-del-av.is-32{width:32px;height:32px}
.kode-del-av.is-muted{filter:grayscale(1);opacity:.58}
.kode-del-av-mono{font-size:10.5px;font-weight:700;color:var(--dsw-alias-label-primary)}
.kode-del-av-status{position:absolute;right:-1px;bottom:-1px;width:9px;height:9px;box-sizing:border-box;border-radius:50%;corner-shape:round;border:1.5px solid var(--dsw-alias-settings-card-fill,#181d2a)}
.kode-del-av-status.is-online{background:#1a7f37}
.kode-del-av-status.is-quota{background:#9a6700}
.kode-del-av-status.is-archived{background:#cf222e}
.kode-del-av-status.is-self{background:var(--dsw-alias-label-tertiary)}
body[data-ds-dark-theme] .kode-del-av-status.is-online{background:#3fb950}
body[data-ds-dark-theme] .kode-del-av-status.is-quota{background:#d29922}
body[data-ds-dark-theme] .kode-del-av-status.is-archived{background:#f85149}
/* Compact summary strip, delivery mode cards & agent tuning row */
.kode-del-summary-strip{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:7px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-settings-card-fill);border:.5px solid transparent;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kode-del-summary-strip strong{color:var(--dsw-alias-label-primary)}
.kode-del-summary-tags{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.kode-del-mode-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;min-width:0}
.kode-del-mode-card{text-align:left;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill);color:inherit;font:inherit;display:flex;flex-direction:column;gap:4px;min-width:0;cursor:pointer;transition:border-color 120ms ease,background 120ms ease}
.kode-del-mode-card:hover:not(:disabled){border-color:var(--dsw-alias-border-l1)}
.kode-del-mode-card[aria-checked=true]{border-color:var(--dsw-alias-state-business-primary,#3b71e8);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 10%,var(--dsw-alias-settings-card-fill))}
.kode-del-mode-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-del-mode-card>p{margin:0;font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.45}
.kode-del-tuning-grid{display:grid;grid-template-columns:1.35fr 1fr;gap:9px;min-width:0}
.kode-del-tuning-card{padding:9px 11px;border-radius:var(--dsw-radius-md,8px);border:.5px solid transparent;background:var(--dsw-alias-settings-card-fill);display:flex;flex-direction:column;justify-content:space-between;gap:7px;min-width:0}
.kode-del-tuning-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-del-fast-row{display:flex;align-items:center;justify-content:space-between;gap:10px}
.kode-del-fast-row>.kode-config-note{margin:0}
/* Governance collapsible bar */
.kode-del-gov-details{border:.5px solid transparent;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-settings-card-fill);padding:9px 12px}
.kode-del-gov-details>summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.kode-del-gov-details>summary::-webkit-details-marker{display:none}
.kode-del-gov-details[open]>summary{margin-bottom:10px;color:var(--dsw-alias-label-primary)}
.kode-del-field.is-disabled{opacity:.7}
.kode-del-field.is-disabled input:disabled{cursor:not-allowed;opacity:.75}
/* Error / Warning Callout */
.kode-del-callout{padding:10px 12px;border-radius:var(--dsw-radius-md,8px);font-size:12px;line-height:1.5;display:flex;align-items:flex-start;gap:8px}
.kode-del-callout.is-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 11%,transparent);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 42%,transparent);color:var(--dsw-alias-label-primary)}
.kode-del-callout.is-warn{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#9a6700) 12%,transparent);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#9a6700) 42%,transparent);color:var(--dsw-alias-label-primary)}
.kode-del-callout-body{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.kode-del-callout-body>p{margin:0}
.kode-del-callout-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
/* List Filter Chips */
.kode-del-list-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.kode-del-filter-tabs{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.kode-del-filter-tab{display:inline-flex;align-items:center;gap:5px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-secondary);padding:3px 10px;border-radius:999px;font:inherit;font-size:12px;font-weight:500;line-height:18px;cursor:pointer;transition:background 120ms ease,border-color 120ms ease,color 120ms ease}
.kode-del-filter-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-del-filter-tab[aria-pressed=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 12%,transparent);color:var(--dsw-alias-state-business-primary,#3b71e8);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b71e8) 42%,transparent);font-weight:600}
.kode-del-filter-tab.has-issue:not([aria-pressed=true]){color:var(--dsw-alias-state-error-primary,#cf222e);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 35%,transparent)}
.kode-del-filter-count{font-size:11px;font-variant-numeric:tabular-nums;opacity:.85}
@container (max-width:580px){.kode-del-field-grid-2,.kode-del-field-grid-4,.kode-del-mode-grid,.kode-del-tuning-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:640px){.kode-del-field-grid-2,.kode-del-field-grid-4,.kode-del-mode-grid,.kode-del-tuning-grid{grid-template-columns:minmax(0,1fr)}}
@media(prefers-reduced-motion:reduce){.kode-del-floating-popover{animation:none}}
.kode-image-viewer{position:fixed;inset:0;z-index:10000;overflow:hidden;background:#0a0c0b;color:#fff}
.kode-image-viewer-mask{position:absolute;inset:0;background:#0a0c0b}
.kode-image-viewer-stage{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;display:grid;place-items:center;padding:48px 44px 90px;overflow:hidden;pointer-events:none;touch-action:none;user-select:none}
.kode-image-viewer-image{display:block;max-width:calc(100vw - 88px);max-height:calc(100vh - 138px);pointer-events:auto;border-radius:8px;box-shadow:0 20px 64px rgba(0,0,0,.52);transform-origin:center;user-select:none;-webkit-user-drag:none;cursor:zoom-in}
.kode-image-viewer-close{position:absolute;top:calc(var(--dsh-frame-chrome-top,0px) + 16px);right:18px;z-index:2;display:grid;width:36px;height:36px;padding:0;place-items:center;border:1px solid var(--dsw-alias-border-l2-darkmode-thin,#464e48);border-radius:999px;background:var(--dsw-specific-input-major,#1b1f1c);color:var(--dsw-alias-label-primary,#eef2ee);box-shadow:0 4px 14px rgba(0,0,0,.3);cursor:pointer}
.kode-image-viewer-close:hover{background:var(--dsw-alias-interactive-bg-hover-solid,#303733)}
.kode-image-viewer-toolbar{position:absolute;bottom:20px;left:50%;z-index:2;display:flex;align-items:center;gap:4px;max-width:calc(100vw - 20px);padding:5px;border:1px solid var(--dsw-alias-border-l2-darkmode-thin,#3d453f);border-radius:999px;background:var(--dsw-specific-input-major,#1b1f1c);box-shadow:0 10px 28px rgba(0,0,0,.38);transform:translateX(-50%)}
.kode-image-viewer-toolbar button{display:inline-flex;min-width:32px;height:32px;padding:0 9px;align-items:center;justify-content:center;gap:4px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,#edf1ee);font:inherit;font-size:13px;line-height:1;cursor:pointer}
.kode-image-viewer-toolbar button:hover{background:var(--dsw-alias-interactive-bg-hover,#303733)}
.kode-image-viewer-percent{min-width:58px;color:var(--dsw-alias-label-secondary,#dce3dd);font-size:12px;font-variant-numeric:tabular-nums}
.kode-image-viewer-fit{width:auto;padding:0 11px;color:var(--dsw-alias-label-secondary,#bfc8c1);font-size:12px}
.kode-image-viewer-close:focus-visible,.kode-image-viewer-toolbar button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-accent-primary,#6aa6ff));outline-offset:2px}
.kode-preview .kode-file-media-button{display:flex;align-items:center;justify-content:center;width:100%;min-height:0;padding:0;border:0;border-radius:8px;background:transparent;color:inherit;cursor:zoom-in;line-height:0}
.kode-preview .kode-file-media-button:hover{background:transparent}
.kode-preview .kode-file-media-button .kode-file-media{max-width:100%;max-height:70vh}
@media(max-width:640px){.kode-image-viewer-stage{padding:46px 16px 84px}.kode-image-viewer-close{top:calc(var(--dsh-frame-chrome-top,0px) + 12px);right:12px}}
@media(prefers-reduced-motion:reduce){.kode-image-viewer-image{transition:none}}
/* Settings IA V2 shell (Q3 3-group lightweight rail + Q4 Path 1A DSH drill-down) */
.kode-settings-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center}
.kode-settings-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.24));backdrop-filter:var(--dsw-mask-blur,none)}
.kode-settings-panel{position:relative;z-index:1;display:grid;grid-template-columns:220px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);grid-template-areas:'title header' 'nav options';width:824px;height:min(800px,calc(100vh - 2 * max(24px,var(--dsh-frame-overlay-top,24px))));max-width:calc(100vw - 48px);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel,16px);overflow:hidden;background:var(--dsw-alias-bg-layer-2);backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:var(--dsw-elevation-prominent);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
.kode-settings-panel:focus{outline:none}
.kode-settings-nav-title{grid-area:title;padding:20px 12px 10px 20px;font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));border-right:1px solid var(--dsw-alias-border-l2)}
.kode-settings-rail{grid-area:nav;min-width:0;min-height:0;display:flex;flex-direction:column;padding:6px 10px 14px;box-sizing:border-box;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));border-right:1px solid var(--dsw-alias-border-l2)}
.kode-settings-rail-list{display:flex;flex-direction:column;min-height:0;overflow-y:auto}
.kode-settings-rail-group{display:flex;flex-direction:column;gap:2px}
.kode-settings-rail-group+.kode-settings-rail-group{margin-top:10px}
.kode-settings-rail-group-label{padding:4px 10px 3px;font-size:11px;line-height:16px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary);user-select:none}
.kode-settings-rail-cell{display:flex;align-items:center;gap:8px;width:100%;height:34px;padding:6px 10px;box-sizing:border-box;border:0;border-radius:var(--dsw-radius-sm,7px);background:transparent;cursor:pointer;font-family:inherit;font-size:13px;line-height:20px;font-weight:450;color:var(--dsw-alias-label-secondary);text-align:left;transition:background-color 120ms ease,color 120ms ease}
@media(hover:hover){.kode-settings-rail-cell:hover{background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.kode-settings-rail-cell.is-active{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-specific-sidebar-nav-item-active));color:var(--dsw-alias-label-primary);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary,#4353d8);font-weight:600}
.kode-settings-rail-cell:focus-visible,.kode-settings-shell-close:focus-visible,.kode-settings-back-btn:focus-visible,.kode-settings-subtab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b71e8));outline-offset:-2px}
.kode-settings-rail-icon{display:flex;flex:none;align-items:center;justify-content:center}
.kode-settings-rail-label{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.kode-settings-rail-ext{flex:none;font-size:11px;line-height:1;color:var(--dsw-alias-label-tertiary)}
.kode-settings-shell-header{grid-area:header;display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:54px;padding:12px 14px 10px 24px;box-sizing:border-box;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-settings-shell-actions{min-width:0;display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-left:auto}
.kode-settings-shell-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;cursor:pointer;color:var(--dsw-alias-label-primary)}
@media(hover:hover){.kode-settings-shell-close:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}
.kode-settings-shell-options{grid-area:options;min-width:0;min-height:0;padding:16px 24px 24px;overflow-y:auto}
.kode-settings-breadcrumb{display:flex;align-items:center;gap:6px;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-settings-back-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px 0 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap}
@media(hover:hover){.kode-settings-back-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.kode-settings-crumb-sep{color:var(--dsw-alias-label-tertiary);user-select:none}
.kode-settings-crumb-current{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--dsw-alias-label-primary)}
.kode-settings-dsh-sub{display:flex;flex-direction:column;gap:16px;min-width:0}
.kode-settings-dsh-head{display:flex;flex-direction:column;gap:12px;min-width:0}
.kode-settings-dsh-head-copy{display:flex;flex-direction:column;gap:4px;min-width:0}
.kode-settings-dsh-head-copy>.kode-settings-section-title{margin:0}
.kode-settings-dsh-head-copy>.kode-config-note{margin:0}
.kode-settings-subtabs{display:inline-flex;align-items:center;gap:3px;padding:3px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-module-platform);align-self:flex-start}
.kode-settings-subtab{height:28px;padding:0 12px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,color 120ms ease}
@media(hover:hover){.kode-settings-subtab:hover{color:var(--dsw-alias-label-primary)}}
.kode-settings-subtab[aria-selected=true]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.14)}
body[data-ds-dark-theme] .kode-settings-subtab[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-settings-card-fill));box-shadow:0 1px 2px rgba(0,0,0,.28)}
.kode-settings-dsh-body{min-width:0}
.kode-settings-dsh-signin-card{display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:18px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-settings-card-fill)}
.kode-settings-dsh-signin-title{font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}
.kode-settings-dsh-signin-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
@media(max-width:767px){html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-overlay{position:absolute;height:100%;background:var(--dsw-alias-bg-layer-2)}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-panel{grid-template-columns:minmax(0,1fr) auto;grid-template-rows:auto auto minmax(0,1fr);grid-template-areas:'title header' 'nav nav' 'options options';width:100%;max-width:none;height:100%;border-radius:0}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-nav-title{padding:20px 0 0 16px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-shell-header{min-height:auto;padding:18px 16px 0 10px}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail{padding:0}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-list{flex-direction:row;gap:4px;padding:10px 16px 12px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-list::-webkit-scrollbar{display:none}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-group{display:contents}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-group-label{display:none}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-cell{flex:1 0 auto;width:auto;justify-content:center;min-width:104px;padding:0 12px}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-rail-label{flex:none}html:not([data-windows-titlebar]):not([data-platform='darwin']) .kode-settings-shell-options{padding:0 16px 24px}}
/* Genre II · Liquid Glass floating dual-island partner topbar (partner sessions only). */
/* U1 · Unified floating surface tokens (999px topbar capsules / 16px cards & menus + glass material). */
:root,body{
  --kode-float-radius-island:999px;
  --kode-float-radius-card:16px;
  --kode-float-radius-seg:999px;
  --kode-float-radius-btn:999px;
  --kode-float-radius-row:10px;
  --kode-float-blur:blur(26px) saturate(180%);
  --kode-float-card-blur:blur(28px) saturate(190%);
  --kode-float-island-bg:rgba(255,255,255,.82);
  --kode-float-card-bg:rgba(255,255,255,.74);
  --kode-float-card-motion-bg:rgba(255,255,255,.92);
  --kode-float-composer-motion-bg:rgba(255,255,255,.92);
  --kode-float-panel-motion-bg:rgba(255,255,255,.95);
  --kode-float-sidebar-motion-bg:rgba(255,255,255,.92);
  --kode-glass-slice-tint:rgba(255,255,255,.74);
  --kode-float-border:rgba(15,23,42,.10);
  --kode-float-highlight:inset 0 1px 0 rgba(255,255,255,.94),inset 0 -1px 0 rgba(15,23,42,.04);
  --kode-float-shadow:0 10px 28px rgba(15,23,42,.10),0 1px 3px rgba(15,23,42,.05),var(--kode-float-highlight);
  --kode-float-card-shadow:0 14px 36px rgba(15,23,42,.12),0 2px 6px rgba(15,23,42,.06),var(--kode-float-highlight);
}
body[data-ds-dark-theme]{
  --kode-float-island-bg:rgba(20,24,35,.76);
  --kode-float-card-bg:rgba(20,24,36,.68);
  --kode-float-card-motion-bg:rgba(20,24,36,.90);
  --kode-float-composer-motion-bg:rgba(20,24,36,.90);
  --kode-float-panel-motion-bg:rgba(20,24,36,.93);
  --kode-float-sidebar-motion-bg:rgba(20,24,36,.90);
  --kode-glass-slice-tint:rgba(20,24,36,.70);
  --kode-float-border:rgba(255,255,255,.16);
  --kode-float-highlight:inset 0 1px 0 rgba(255,255,255,.22),inset 0 -1px 0 rgba(0,0,0,.22);
  --kode-float-shadow:0 10px 28px rgba(0,0,0,.40),0 1px 2px rgba(0,0,0,.24),var(--kode-float-highlight);
  --kode-float-card-shadow:0 16px 42px rgba(0,0,0,.46),0 2px 8px rgba(0,0,0,.24),var(--kode-float-highlight);
}
/* Note: DSH wraps renderSlot('conversation.header') in <div data-slot="conversation.header" style="display:contents">
   and renderFactorySlot('conversation.content') in <div data-slot-factory="conversation.content" style="display:contents">.
   Match both the real DSH slot-wrapped tree and flat DOM fixtures so <header> always floats over [data-conversation-content]. */
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]){
  --kode-pg-header-height:62px;
  --kode-pg-header-pad-top:11px;
  --kode-pg-header-pad-inline:16px;
  --kode-pg-header-pad-bottom:9px;
  --kode-pg-scroll-top:66px;
  --kode-pg-scroll-pad-top:72px;
  --kode-pg-header-bg:linear-gradient(to bottom,color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 48%,transparent) 0%,color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 10%,transparent) 72%,transparent 100%);
}
body[data-ds-dark-theme] [data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]){
  --kode-pg-header-bg:linear-gradient(to bottom,color-mix(in srgb,var(--dsw-alias-bg-base,#111520) 52%,transparent) 0%,color-mix(in srgb,var(--dsw-alias-bg-base,#111520) 12%,transparent) 72%,transparent 100%);
}
[data-phase]:has([data-conversation-content][data-kode-scene]):has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]),
body[data-ds-dark-theme] [data-phase]:has([data-conversation-content][data-kode-scene]):has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]){
  --kode-pg-header-bg:transparent;
}
[data-phase]:has(> header .kode-pg-bar[data-width-tier="compact"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="compact"]),
[data-phase]:has(> header .kode-pg-bar[data-width-tier="narrow"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="narrow"]){
  --kode-pg-header-height:56px;
  --kode-pg-header-pad-top:10px;
  --kode-pg-header-pad-inline:10px;
  --kode-pg-header-pad-bottom:8px;
  --kode-pg-scroll-top:60px;
  --kode-pg-scroll-pad-top:66px;
}
[data-phase]:has(> header .kode-pg-bar[data-width-tier="ultra"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="ultra"]){
  --kode-pg-header-height:54px;
  --kode-pg-header-pad-top:10px;
  --kode-pg-header-pad-inline:8px;
  --kode-pg-header-pad-bottom:8px;
  --kode-pg-scroll-top:58px;
  --kode-pg-scroll-pad-top:64px;
}
html[data-kode-platform=macos] [data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]){
  --kode-pg-header-pad-top:8px;
  --kode-pg-header-pad-bottom:14px;
}
html[data-kode-platform=macos] [data-phase]:has(> header .kode-pg-bar[data-width-tier="compact"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="compact"]),
html[data-kode-platform=macos] [data-phase]:has(> header .kode-pg-bar[data-width-tier="narrow"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="narrow"]),
html[data-kode-platform=macos] [data-phase]:has(> header .kode-pg-bar[data-width-tier="ultra"], > [data-slot="conversation.header"] > header .kode-pg-bar[data-width-tier="ultra"]){
  --kode-pg-header-pad-top:8px;
  --kode-pg-header-pad-bottom:12px;
}
:is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]){
  position:absolute;
  top:0;
  left:0;
  right:0;
  z-index:25;
  display:flex;
  align-items:center;
  gap:8px;
  box-sizing:border-box;
  height:var(--kode-pg-header-height,62px);
  min-height:var(--kode-pg-header-height,62px);
  padding:var(--kode-pg-header-pad-top,11px) var(--kode-pg-header-pad-inline,16px) var(--kode-pg-header-pad-bottom,9px);
  border-bottom:0;
  overflow:visible;
  pointer-events:none;
  -webkit-app-region:drag;
  background:var(--kode-pg-header-bg,transparent);
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] :is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]){
  position:absolute;
  top:0;
  left:0;
  right:0;
  margin-inline-start:0;
  height:var(--kode-pg-header-height,62px);
  min-height:var(--kode-pg-header-height,62px);
  padding:var(--kode-pg-header-pad-top,8px) var(--kode-pg-header-pad-inline,16px) var(--kode-pg-header-pad-bottom,14px);
  border-bottom:0;
  background:var(--kode-pg-header-bg,transparent);
}
/* Bug #1: start partner header box at --kode-header-drag-start so DOM-later HEADER drag region never covers sidebar +/◧ or traffic lights. */
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] :is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]){
  left:var(--kode-header-drag-start,256px);
  right:0;
  margin-inline-start:0;
  border-top-left-radius:0;
  padding-inline-start:0;
  transition:left 220ms cubic-bezier(.22,1,.36,1);
}
html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"][data-sidebar-drawer] > [class$="_centerCol"] :is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]){
  left:0;
  margin-inline-start:0;
  padding-inline-start:max(var(--kode-pg-header-pad-inline,16px),var(--dsh-frame-leading-clearance,0px));
}
/* Blank Hero phase with wallpaper: float the empty header transparently so the wallpaper fills cleanly to y = 0, starting at --kode-header-drag-start to avoid covering sidebar +/◧. */
:is([data-phase="hero"]:has([data-conversation-content][data-kode-scene]),[data-phase="hero"]:has([data-conversation-content][data-kode-scene]) > [data-slot="conversation.header"]) > header[data-window-drag],
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] :is([data-phase="hero"]:has([data-conversation-content][data-kode-scene]),[data-phase="hero"]:has([data-conversation-content][data-kode-scene]) > [data-slot="conversation.header"]) > header[data-window-drag]{
  position:absolute;
  top:0;
  left:0;
  right:0;
  margin-inline-start:0;
  z-index:25;
  background:transparent;
  border-bottom:0;
}
html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] :is([data-phase="hero"]:has([data-conversation-content][data-kode-scene]),[data-phase="hero"]:has([data-conversation-content][data-kode-scene]) > [data-slot="conversation.header"]) > header[data-window-drag]{
  left:var(--kode-header-drag-start,256px);
  right:0;
  margin-inline-start:0;
  padding-inline-start:0;
}
:is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]) > [data-conversation-header-leading]{
  pointer-events:auto;
  -webkit-app-region:no-drag;
}
:is([data-phase],[data-phase] > [data-slot="conversation.header"]) > header[data-window-drag]:has([data-kode-partner-topbar]) > [data-conversation-header-leading]:empty{
  display:none;
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-conversation-scroll]{
  padding-top:var(--kode-pg-scroll-top,66px);
  scroll-padding-top:var(--kode-pg-scroll-pad-top,72px);
}
/* Static/plain scenes: re-project [data-conversation-content]'s own background onto a top-faded ::after veil (sibling of [data-conversation-scroll]) so scrolled text dissolves into the exact wallpaper without making [data-conversation-scroll] a backdrop root (preserving live backdrop-filter on .kode-bot-settings-topbar, .kode-goal-panel, and .kode-subagents-panel-head). */
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-conversation-content]:not([data-kode-scene-motion]){
  position:relative;
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-conversation-content]:not([data-kode-scene-motion])::after{
  content:"";
  position:absolute;
  inset:0;
  z-index:20;
  pointer-events:none;
  background-color:inherit;
  background-image:inherit;
  background-size:inherit;
  background-position:inherit;
  background-repeat:inherit;
  -webkit-mask-image:linear-gradient(to bottom,#000 0px,#000 14px,rgba(0,0,0,.68) 40px,transparent var(--kode-pg-scroll-top,66px));
  mask-image:linear-gradient(to bottom,#000 0px,#000 14px,rgba(0,0,0,.68) 40px,transparent var(--kode-pg-scroll-top,66px));
}
/* Motion video scenes disable descendant backdrop-filter already, so masking [data-conversation-scroll] lets live <video> show cleanly to y=0 with zero prose bleed-through. */
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-conversation-content][data-kode-scene-motion] [data-conversation-scroll]{
  -webkit-mask-image:linear-gradient(to bottom,transparent 0px,transparent 14px,rgba(0,0,0,.32) 40px,#000 var(--kode-pg-scroll-top,66px));
  mask-image:linear-gradient(to bottom,transparent 0px,transparent 14px,rgba(0,0,0,.32) 40px,#000 var(--kode-pg-scroll-top,66px));
}
/* Cindy-style bottom 32px transcript fade on .viewArea under [data-kode-scene-motion]: dissolves scrolled prose right before sticky [data-composer-seat] without ever masking the composer itself, tracking multiline --dsh-composer-height live. */
@keyframes kode-viewarea-bottom-mask-scroll{
  from{
    -webkit-mask-position:0 calc(-1 * var(--kode-pg-scroll-top,0px));
    mask-position:0 calc(-1 * var(--kode-pg-scroll-top,0px));
  }
  to{
    -webkit-mask-position:0 calc(100% + var(--dsh-composer-height,140px));
    mask-position:0 calc(100% + var(--dsh-composer-height,140px));
  }
}
@supports (animation-timeline:scroll()){
  [data-conversation-content][data-kode-scene-motion] [data-conversation-scroll]:not(:has([data-conversation-composer-overlay])) :is([class$="_viewArea"],.viewArea){
    -webkit-mask-image:linear-gradient(to bottom,#000 0%,#000 calc(100% - var(--dsh-composer-height,140px)),transparent calc(100% - var(--dsh-composer-height,140px) + 32px),transparent 100%);
    mask-image:linear-gradient(to bottom,#000 0%,#000 calc(100% - var(--dsh-composer-height,140px)),transparent calc(100% - var(--dsh-composer-height,140px) + 32px),transparent 100%);
    -webkit-mask-repeat:no-repeat;
    mask-repeat:no-repeat;
    -webkit-mask-size:100% var(--dsh-conversation-viewport-height,100%);
    mask-size:100% var(--dsh-conversation-viewport-height,100%);
    -webkit-mask-position:0 calc(-1 * var(--kode-pg-scroll-top,0px));
    mask-position:0 calc(-1 * var(--kode-pg-scroll-top,0px));
    animation:kode-viewarea-bottom-mask-scroll 1s linear both;
    animation-timeline:scroll(nearest y);
  }
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) .kode-bot-settings-view{
  padding-top:4px;
  height:auto;
  overflow:visible;
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) .kode-bot-settings-topbar{
  top:4px;
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-session-panel]{
  top:var(--kode-pg-scroll-top,66px);
  max-height:calc(var(--dsh-conversation-viewport-height,100dvh) - var(--dsh-composer-height,152px) - 82px);
}
[data-phase]:has(> header [data-kode-partner-topbar], > [data-slot="conversation.header"] > header [data-kode-partner-topbar]) [data-conversation-scroll] [data-chat-aside] [data-session-panel]{
  top:0;
}
.kode-pg-bar{
  flex:1 1 auto;
  width:100%;
  min-width:0;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  pointer-events:none;
  container-type:inline-size;
}
.kode-pg-drag-spacer{
  flex:1 1 auto;
  align-self:stretch;
  min-width:4px;
  pointer-events:none;
  -webkit-app-region:drag;
}
html[data-kode-platform=macos] .kode-pg-drag-spacer{
  pointer-events:auto;
  -webkit-app-region:drag;
}
.kode-pg-island{
  pointer-events:auto;
  -webkit-app-region:no-drag;
  position:relative;
  display:inline-flex;
  align-items:center;
  box-sizing:border-box;
  height:40px;
  border-radius:var(--kode-float-radius-island,999px);
  corner-shape:round;
  background:var(--kode-float-island-bg,rgba(255,255,255,.82));
  backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  -webkit-backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  border:1px solid var(--kode-float-border,rgba(15,23,42,.10));
  box-shadow:var(--kode-float-shadow,0 10px 28px rgba(15,23,42,.10),0 1px 3px rgba(15,23,42,.05),inset 0 1px 0 rgba(255,255,255,.94),inset 0 -1px 0 rgba(15,23,42,.04));
  color:var(--dsw-alias-label-primary,#141923);
  transition:background-color 200ms ease,border-color 200ms ease,box-shadow 200ms ease;
}
.kode-pg-island button,
.kode-pg-island a,
.kode-pg-island [role="tab"],
.kode-pg-island [role="button"]{
  -webkit-app-region:no-drag;
}
body[data-ds-dark-theme] .kode-pg-island{
  background:var(--kode-float-island-bg,rgba(20,24,35,.76));
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:var(--kode-float-shadow,0 10px 28px rgba(0,0,0,.40),0 1px 2px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.22),inset 0 -1px 0 rgba(0,0,0,.22));
  color:var(--dsw-alias-label-primary,#eef2fa);
}
.kode-pg-left{
  padding:4px 5px 4px 7px;
  gap:8px;
  min-width:0;
  flex:0 1 auto;
  max-width:100%;
  overflow:hidden;
}
.kode-pg-avatar{
  width:24px;
  height:24px;
  border-radius:50%;
  overflow:hidden;
  flex:none;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  box-shadow:0 1px 4px rgba(15,23,42,.16),0 0 0 1.5px rgba(255,255,255,.85);
}
body[data-ds-dark-theme] .kode-pg-avatar{
  box-shadow:0 1px 5px rgba(0,0,0,.45),0 0 0 1.5px rgba(255,255,255,.22);
}
.kode-pg-bar .kode-pg-identity{
  display:inline-flex;
  align-items:center;
  gap:4px;
  min-width:0;
  flex:0 1 auto;
  overflow:hidden;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb-seg{
  display:inline-flex;
  align-items:center;
  gap:4px;
  min-width:0;
  flex:0 1 auto;
  max-width:100%;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb-seg.is-ancestor{
  flex:0 2 auto;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb{
  display:inline-flex;
  align-items:center;
  flex:0 1 auto;
  min-width:0;
  max-width:112px;
  height:24px;
  padding:0 6px;
  border:0;
  border-radius:999px;
  corner-shape:round;
  background:transparent;
  color:var(--dsw-alias-label-secondary,rgba(20,25,35,.72));
  font:inherit;
  font-size:12.5px;
  font-weight:550;
  cursor:pointer;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  transition:background 120ms ease,color 120ms ease;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb:hover{
  background:rgba(15,23,42,.06);
  color:var(--dsw-alias-label-primary,#0f172a);
}
body[data-ds-dark-theme] .kode-pg-bar .kode-pg-identity .kode-pg-crumb{
  color:rgba(232,238,250,.72);
}
body[data-ds-dark-theme] .kode-pg-bar .kode-pg-identity .kode-pg-crumb:hover{
  background:rgba(255,255,255,.10);
  color:#ffffff;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb:focus-visible{
  outline:2px solid var(--dsw-focus-ring-color,#2563eb);
  outline-offset:1px;
}
.kode-pg-bar .kode-pg-identity .kode-lineage-parent{
  order:-1;
  display:inline-flex;
  align-items:center;
  gap:4px;
  min-width:0;
  flex:0 1 auto;
}
.kode-pg-bar .kode-pg-identity .kode-parent-crumb{
  height:24px;
  max-width:112px;
  padding:0 6px;
  border:0;
  border-radius:999px;
  corner-shape:round;
  background:transparent;
  color:var(--dsw-alias-label-secondary,rgba(20,25,35,.72));
  font-size:12.5px;
  font-weight:550;
  gap:3px;
}
.kode-pg-bar .kode-pg-identity .kode-parent-crumb:hover{
  background:rgba(15,23,42,.06);
  color:var(--dsw-alias-label-primary,#0f172a);
}
body[data-ds-dark-theme] .kode-pg-bar .kode-pg-identity .kode-parent-crumb{
  color:rgba(232,238,250,.72);
}
body[data-ds-dark-theme] .kode-pg-bar .kode-pg-identity .kode-parent-crumb:hover{
  background:rgba(255,255,255,.10);
  color:#ffffff;
}
.kode-pg-bar .kode-pg-identity .kode-parent-crumb-avatar{
  display:none;
}
.kode-pg-bar .kode-pg-identity .kode-parent-crumb-sep,
.kode-pg-crumb-sep{
  flex:none;
  opacity:.42;
  font-size:12px;
  line-height:1;
}
.kode-pg-bar .kode-pg-identity .kode-pg-crumb-seg > .kode-pg-name,
.kode-pg-bar .kode-pg-name{
  font-size:13.5px;
  font-weight:600;
  letter-spacing:-.012em;
  line-height:1.3;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
  flex:0 1 auto;
}
.kode-pg-status{
  display:inline-flex;
  align-items:center;
  gap:5px;
  font-size:11px;
  font-weight:600;
  line-height:1.25;
  padding:2px 4px;
  border-radius:999px;
  corner-shape:round;
  white-space:nowrap;
  flex:none;
}
.kode-pg-status::before{
  content:"";
  width:6px;
  height:6px;
  border-radius:50%;
  background:currentColor;
  flex:none;
}
.kode-pg-status[data-tone="awaiting"]{
  color:#9a4d00;
  background:transparent;
  border:0;
}
body[data-ds-dark-theme] .kode-pg-status[data-tone="awaiting"]{
  color:#f5b942;
  background:transparent;
  border:0;
}
.kode-pg-status[data-tone="running"]{
  color:#1d4ed8;
  background:transparent;
  border:0;
}
body[data-ds-dark-theme] .kode-pg-status[data-tone="running"]{
  color:#93c5fd;
  background:transparent;
  border:0;
}
.kode-pg-status[data-tone="delegating"]{
  color:#5b21b6;
  background:transparent;
  border:0;
}
body[data-ds-dark-theme] .kode-pg-status[data-tone="delegating"]{
  color:#c4b5fd;
  background:transparent;
  border:0;
}
.kode-pg-seg{
  display:inline-flex;
  align-items:center;
  padding:2px;
  border-radius:var(--kode-float-radius-seg,999px);
  corner-shape:round;
  background:rgba(15,23,42,.055);
  gap:1px;
  flex:none;
}
body[data-ds-dark-theme] .kode-pg-seg{
  background:rgba(255,255,255,.075);
}
.kode-pg-seg-btn{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  height:26px;
  padding:0 10px;
  border:0;
  border-radius:var(--kode-float-radius-btn,999px);
  corner-shape:round;
  background:transparent;
  font:inherit;
  font-size:12px;
  font-weight:530;
  color:rgba(20,25,35,.68);
  white-space:nowrap;
  cursor:pointer;
  transition:background 140ms ease,color 140ms ease,box-shadow 140ms ease;
}
.kode-pg-seg-btn:hover{
  color:#141923;
}
.kode-pg-seg-btn:focus-visible{
  outline:2px solid var(--dsw-focus-ring-color,#2563eb);
  outline-offset:1px;
}
.kode-pg-seg-btn.is-active{
  color:#0f172a;
  font-weight:620;
  background:rgba(255,255,255,.94);
  box-shadow:0 2px 7px rgba(15,23,42,.10),inset 0 1px 0 #ffffff;
}
body[data-ds-dark-theme] .kode-pg-seg-btn{
  color:rgba(238,242,250,.64);
}
body[data-ds-dark-theme] .kode-pg-seg-btn:hover{
  color:#ffffff;
}
body[data-ds-dark-theme] .kode-pg-seg-btn.is-active{
  color:#ffffff;
  background:rgba(255,255,255,.17);
  box-shadow:0 2px 8px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.26);
}
.kode-pg-right-wrap{
  display:inline-flex;
  align-items:center;
  gap:7px;
  flex:none;
  pointer-events:none;
}
.kode-pg-tools{
  z-index:1;
  padding:4px 5px;
  gap:2px;
  flex:none;
  background:transparent;
  border-color:transparent;
  box-shadow:none;
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme] .kode-pg-tools{
  background:transparent;
  border-color:transparent;
  box-shadow:none;
}
.kode-pg-tools::before{
  content:"";
  position:absolute;
  inset:-1px;
  z-index:-1;
  border-radius:var(--kode-float-radius-island,999px);
  corner-shape:round;
  pointer-events:none;
  background:var(--kode-float-island-bg,rgba(255,255,255,.82));
  backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  -webkit-backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  border:1px solid var(--kode-float-border,rgba(15,23,42,.10));
  box-shadow:var(--kode-float-shadow,0 10px 28px rgba(15,23,42,.10),0 1px 3px rgba(15,23,42,.05),inset 0 1px 0 rgba(255,255,255,.94),inset 0 -1px 0 rgba(15,23,42,.04));
  transition:background-color 200ms ease,border-color 200ms ease,box-shadow 200ms ease;
}
body[data-ds-dark-theme] .kode-pg-tools::before{
  background:var(--kode-float-island-bg,rgba(20,24,35,.76));
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:var(--kode-float-shadow,0 10px 28px rgba(0,0,0,.40),0 1px 2px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.22),inset 0 -1px 0 rgba(0,0,0,.22));
}
.kode-pg-tools-tray[data-tray-mode="none"],
.kode-pg-tools-tray[data-tray-mode="utilities"]{
  display:contents;
}
.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="false"],
.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="false"]{
  position:fixed;
  top:-9999px;
  left:-9999px;
  visibility:hidden;
  pointer-events:none;
  opacity:0;
}
.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],
.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]{
  position:absolute;
  top:calc(100% + 8px);
  right:0;
  z-index:60;
  display:inline-flex;
  align-items:center;
  gap:4px;
  padding:5px 6px;
  border-radius:var(--kode-float-radius-card,16px);
  background:var(--kode-float-card-bg,rgba(255,255,255,.87));
  backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  -webkit-backdrop-filter:var(--kode-float-blur,blur(26px) saturate(180%));
  border:1px solid var(--kode-float-border,rgba(15,23,42,.10));
  box-shadow:var(--kode-float-card-shadow,0 14px 36px rgba(15,23,42,.12),0 2px 6px rgba(15,23,42,.06),inset 0 1px 0 rgba(255,255,255,.94));
  pointer-events:auto;
  -webkit-app-region:no-drag;
}
body[data-ds-dark-theme] .kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],
body[data-ds-dark-theme] .kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]{
  background:var(--kode-float-card-bg,rgba(22,25,35,.82));
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:var(--kode-float-card-shadow,0 16px 42px rgba(0,0,0,.46),inset 0 1px 0 rgba(255,255,255,.22));
}
.kode-pg-utilities-group[data-utilities-folded="false"]{
  display:inline-flex;
  align-items:center;
  gap:2px;
  flex:none;
}
.kode-pg-slot{
  display:inline-flex;
  align-items:center;
  gap:2px;
  flex:none;
}
.kode-pg-slot:empty{
  display:none;
}
.kode-pg-slot button{
  height:30px;
  min-width:30px;
  border-radius:var(--kode-float-radius-btn,999px);
  corner-shape:round;
  background:transparent;
  color:rgba(20,25,35,.72);
  transition:background 130ms ease,color 130ms ease,box-shadow 130ms ease;
}
.kode-pg-slot button:hover:not(:disabled){
  background:rgba(255,255,255,.72);
  color:#0f172a;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.90);
}
body[data-ds-dark-theme] .kode-pg-slot button{
  color:rgba(232,238,250,.76);
}
body[data-ds-dark-theme] .kode-pg-slot button:hover:not(:disabled){
  background:rgba(255,255,255,.13);
  color:#ffffff;
  box-shadow:none;
}
.kode-pg-glass-btn{
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:4px;
  height:30px;
  min-width:30px;
  padding:0 7px;
  border:0;
  border-radius:var(--kode-float-radius-btn,999px);
  corner-shape:round;
  background:transparent;
  color:rgba(20,25,35,.72);
  font:inherit;
  font-size:12px;
  font-weight:600;
  cursor:pointer;
  white-space:nowrap;
  flex:none;
  transition:background 130ms ease,color 130ms ease,box-shadow 130ms ease;
}
.kode-pg-glass-btn:hover{
  background:rgba(255,255,255,.72);
  color:#0f172a;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.90);
}
.kode-pg-glass-btn:focus-visible{
  outline:2px solid var(--dsw-focus-ring-color,#2563eb);
  outline-offset:1px;
}
body[data-ds-dark-theme] .kode-pg-glass-btn{
  color:rgba(232,238,250,.76);
}
body[data-ds-dark-theme] .kode-pg-glass-btn:hover{
  background:rgba(255,255,255,.13);
  color:#ffffff;
  box-shadow:none;
}
.kode-pg-glass-btn.is-active{
  background:rgba(37,99,235,.13);
  color:#1d4ed8;
}
body[data-ds-dark-theme] .kode-pg-glass-btn.is-active{
  background:rgba(96,165,250,.22);
  color:#93c5fd;
}
.kode-pg-ic{
  width:15px;
  height:15px;
  display:block;
  flex:none;
}
.kode-pg-more-anchor{
  display:inline-flex;
  align-items:center;
  justify-content:center;
}
.kode-pg-more-dot{
  position:absolute;
  top:5px;
  right:5px;
  width:6px;
  height:6px;
  border-radius:50%;
  background:#a855f7;
  box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,#ffffff);
  pointer-events:none;
}
body[data-ds-dark-theme] .kode-pg-more-dot{
  box-shadow:0 0 0 1.5px #141823;
}
.kode-pg-more-menu{
  width:272px;
  max-width:calc(100vw - 24px);
  border-radius:var(--kode-float-radius-card,16px);
  padding:6px;
}
.kode-pg-menu-section{
  display:flex;
  flex-direction:column;
  gap:2px;
}
.kode-pg-menu-heading{
  padding:5px 8px 3px;
  font-size:10.5px;
  font-weight:600;
  line-height:14px;
  color:var(--dsw-alias-label-tertiary);
  user-select:none;
}
.kode-pg-menu-sep{
  height:1px;
  margin:4px 6px;
  background:var(--dsw-alias-border-l3,rgba(127,127,127,.16));
}
/* Responsive width tiers (driven by ResizeObserver on outer .kode-pg-bar). */
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]){
  gap:6px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-island{
  height:36px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-left{
  padding:3px 4px 3px 6px;
  gap:5px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-avatar{
  width:20px;
  height:20px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-identity .kode-pg-crumb-seg > .kode-pg-name,
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-name{
  font-size:12.5px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-identity .kode-pg-crumb,
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-identity .kode-parent-crumb{
  font-size:12px;
  padding:0 4px;
  max-width:82px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-status{
  font-size:10.5px;
  padding:1.5px 5px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-seg-btn{
  height:24px;
  padding:0 7px;
  font-size:11.5px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-right-wrap{
  gap:5px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-tools{
  padding:3px 4px;
  gap:1px;
}
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-glass-btn,
.kode-pg-bar:is([data-width-tier="compact"],[data-width-tier="narrow"]) .kode-pg-slot button{
  height:28px;
  min-width:28px;
  padding:0 5px;
  font-size:11.5px;
}
.kode-pg-bar[data-width-tier="ultra"]{
  gap:5px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-island{
  height:34px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-left{
  padding:3px 4px 3px 5px;
  gap:4px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-avatar{
  width:20px;
  height:20px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-identity .kode-pg-crumb{
  padding:0 4px;
  height:22px;
  font-size:11.5px;
  max-width:54px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-identity .kode-parent-crumb{
  padding:0 3px;
  height:22px;
  font-size:12px;
  max-width:none;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-identity .kode-parent-crumb-name,
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-identity .kode-parent-crumb-sep{
  display:none;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-identity .kode-pg-crumb-seg > .kode-pg-name,
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-name{
  font-size:12px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-status{
  font-size:10.5px;
  padding:1px 5px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-seg-btn{
  height:22px;
  padding:0 6px;
  font-size:11px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-right-wrap{
  gap:5px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-tools{
  padding:3px 4px;
  gap:1px;
}
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-glass-btn,
.kode-pg-bar[data-width-tier="ultra"] .kode-pg-slot button{
  height:26px;
  min-width:26px;
  padding:0 4.5px;
  font-size:11px;
}
/* GPU motion wallpaper degradation: disable live backdrop-filter over video via O(1) body[data-kode-scene-motion] selector,
   keeping refined high-opacity tinted surfaces (topbar 92%/90%, session panel 95%/93%, floating sidebar 92%/90%) at zero blur cost while preventing scrolled prose bleed-through and keeping worst-frame badge contrast >= 4.8:1. */
body[data-kode-scene-motion] .kode-pg-island:not(.kode-pg-tools),
body[data-kode-scene-motion] .kode-pg-tools::before,
body[data-kode-scene-motion] .kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],
body[data-kode-scene-motion] .kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"],
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-island:not(.kode-pg-tools),
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-tools::before{
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#ffffff)) 92%,transparent);
  border-color:var(--dsw-alias-border-l2,rgba(15,23,42,.12));
  box-shadow:0 4px 16px rgba(15,23,42,.08);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-pg-island:not(.kode-pg-tools),
body[data-ds-dark-theme][data-kode-scene-motion] .kode-pg-tools::before,
body[data-ds-dark-theme][data-kode-scene-motion] .kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],
body[data-ds-dark-theme][data-kode-scene-motion] .kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"],
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-island:not(.kode-pg-tools),
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-tools::before{
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#1a2030) 90%,transparent);
  border-color:rgba(255,255,255,.16);
  box-shadow:0 6px 20px rgba(0,0,0,.28);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
/* U1 + Bug #3 · Unified 16px frosted glass for floating session panel & dropdown menus (same glass token as floating sidebar).
   Specificity (0,1,1) / (0,2,0) strictly beats late-mounted upstream SessionPanel .panel (0,1,0) and MenuSurface .surface (0,1,0). */
aside[data-session-panel],
[data-chat-aside] [data-session-panel]{
  border-radius:var(--kode-float-radius-card,16px);
  background:var(--kode-float-card-bg,rgba(255,255,255,.74));
  border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));
  box-shadow:var(--kode-float-card-shadow);
  backdrop-filter:var(--kode-float-card-blur,blur(28px) saturate(190%));
  -webkit-backdrop-filter:var(--kode-float-card-blur,blur(28px) saturate(190%));
}
div[data-menu-material]{
  --dsw-menu-surface-fill:transparent;
  --dsw-menu-backdrop-filter:none;
  border-radius:var(--kode-float-radius-card,16px);
  background:var(--kode-float-card-bg,rgba(255,255,255,.74));
  border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));
  box-shadow:var(--kode-float-card-shadow);
  backdrop-filter:var(--kode-float-card-blur,blur(28px) saturate(190%));
  -webkit-backdrop-filter:var(--kode-float-card-blur,blur(28px) saturate(190%));
}
div[data-menu-material] :is([role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"]){
  border-radius:var(--kode-float-radius-row,10px);
}
body[data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
[data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]){
  background:var(--kode-float-panel-motion-bg,rgba(255,255,255,.95));
  border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));
  box-shadow:0 10px 28px rgba(15,23,42,.12),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]){
  background:var(--kode-float-panel-motion-bg,rgba(20,24,36,.93));
  border:1px solid var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 12px 32px rgba(0,0,0,.42),var(--kode-float-highlight);
}
body[data-kode-scene-motion] div[data-menu-material]{
  background:var(--kode-float-card-motion-bg,rgba(255,255,255,.92));
  border-color:var(--kode-float-border,var(--dsw-alias-border-l2));
  box-shadow:0 10px 28px rgba(15,23,42,.14),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion] div[data-menu-material]{
  background:var(--kode-float-card-motion-bg,rgba(20,24,36,.90));
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 12px 32px rgba(0,0,0,.46),var(--kode-float-highlight);
}
/* Option 1 Floating Glass Sidebar degradation under body[data-kode-scene-motion] video wallpaper (92% light / 90% dark translucent tint, zero blur). */
html:not([data-windows-titlebar]) body[data-kode-scene-motion] [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{
  background:var(--kode-float-sidebar-motion-bg,rgba(255,255,255,.92));
  border-color:var(--kode-float-border,rgba(15,23,42,.12));
  box-shadow:0 10px 28px rgba(15,23,42,.12),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
html:not([data-windows-titlebar]) body[data-ds-dark-theme][data-kode-scene-motion] [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{
  background:var(--kode-float-sidebar-motion-bg,rgba(20,24,36,.90));
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 12px 32px rgba(0,0,0,.42),var(--kode-float-highlight);
}
/* A+B Pre-blurred Static Poster Slice under dynamic video wallpaper (0% per-frame GPU blur, 0 text ghosting):
   - Sidebar & topbar left island anchor purely in CSS so dragging/collapsing the sidebar keeps the blurred wallpaper texture 100% stationary.
   - Composer, session panel, and topbar right island read local --kode-gp-x / --kode-gp-y updated only on mount / ResizeObserver / panel open-close. */
html:not([data-windows-titlebar]) body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{
  background-color:var(--dsw-alias-bg-layer-1,#ffffff);
  background-image:linear-gradient(var(--kode-glass-slice-tint,rgba(255,255,255,.74)),var(--kode-glass-slice-tint,rgba(255,255,255,.74))),var(--kode-glass-blurred-poster);
  background-position:0 0,-8px calc(-1 * var(--kode-float-sidebar-top,8px));
  background-size:100% 100%,var(--kode-gp-vw,100vw) var(--kode-gp-vh,100vh);
  background-repeat:no-repeat;
  background-origin:border-box;
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  box-shadow:0 10px 28px rgba(15,23,42,.12),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
html:not([data-windows-titlebar]) body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{
  background-color:var(--dsw-alias-bg-layer-1,#141824);
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 12px 32px rgba(0,0,0,.42),var(--kode-float-highlight);
}
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] .kode-pg-island.kode-pg-left,
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-island.kode-pg-left{
  background-color:var(--dsw-alias-bg-layer-1,#ffffff);
  background-image:linear-gradient(var(--kode-glass-slice-tint,rgba(255,255,255,.74)),var(--kode-glass-slice-tint,rgba(255,255,255,.74))),var(--kode-glass-blurred-poster);
  background-position:0 0,calc(-1 * var(--kode-float-topbar-left,256px)) calc(-1 * var(--kode-pg-header-pad-top,8px));
  background-size:100% 100%,var(--kode-gp-vw,100vw) var(--kode-gp-vh,100vh);
  background-repeat:no-repeat;
  background-origin:border-box;
  border-color:var(--kode-float-border,rgba(15,23,42,.12));
  box-shadow:0 8px 24px rgba(15,23,42,.10),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] .kode-pg-island.kode-pg-left,
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-island.kode-pg-left{
  background-color:var(--dsw-alias-bg-layer-1,#141824);
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 10px 28px rgba(0,0,0,.38),var(--kode-float-highlight);
}
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] [data-composer-seat] [data-composer-card],
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card,
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] .kode-pg-tools::before,
body[data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-tools::before{
  background-color:var(--dsw-alias-bg-layer-1,#ffffff);
  background-image:linear-gradient(var(--kode-glass-slice-tint,rgba(255,255,255,.74)),var(--kode-glass-slice-tint,rgba(255,255,255,.74))),var(--kode-glass-blurred-poster);
  background-position:0 0,var(--kode-gp-x,0px) var(--kode-gp-y,0px);
  background-size:100% 100%,var(--kode-gp-vw,100vw) var(--kode-gp-vh,100vh);
  background-repeat:no-repeat;
  background-origin:border-box;
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  box-shadow:0 10px 28px rgba(15,23,42,.12),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] [data-composer-seat] [data-composer-card],
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card,
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] .kode-pg-tools::before,
body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-pg-tools::before{
  background-color:var(--dsw-alias-bg-layer-1,#141824);
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 12px 32px rgba(0,0,0,.42),var(--kode-float-highlight);
}
/* Layered Surface Glass for inline chat & subagents components over wallpapers (static lightweight blur / motion zero-GPU frosted tint). */
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-subagents-panel{
  background:rgba(255,255,255,.74);
  border:1px solid var(--kode-float-border,rgba(15,23,42,.13));
  box-shadow:0 16px 40px rgba(15,23,42,.14),var(--kode-float-highlight);
  backdrop-filter:blur(24px) saturate(185%);
  -webkit-backdrop-filter:blur(24px) saturate(185%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-subagents-panel{
  background:rgba(20,24,36,.68);
  border-color:rgba(255,255,255,.20);
  box-shadow:0 18px 44px rgba(0,0,0,.48),var(--kode-float-highlight);
}
body[data-kode-scene-motion] .kode-subagents-panel,
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-panel{
  background:rgba(255,255,255,.95);
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  box-shadow:0 16px 40px rgba(15,23,42,.14),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-subagents-panel,
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-panel{
  background:rgba(20,24,36,.93);
  border-color:rgba(255,255,255,.19);
  box-shadow:0 18px 42px rgba(0,0,0,.48),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-subagents-pill{
  --kode-pill-bg:rgba(255,255,255,.76);
  --kode-pill-seam:#ffffff;
  background:var(--kode-pill-bg);
  box-shadow:0 6px 16px rgba(15,23,42,.10),var(--kode-float-highlight);
  backdrop-filter:blur(16px) saturate(170%);
  -webkit-backdrop-filter:blur(16px) saturate(170%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-subagents-pill{
  --kode-pill-bg:rgba(20,24,36,.66);
  --kode-pill-seam:#232836;
  box-shadow:0 6px 18px rgba(0,0,0,.34),var(--kode-float-highlight);
}
body[data-kode-scene-motion] .kode-subagents-pill,
body[data-kode-scene-motion] .kode-subagents-dock[data-open] .kode-subagents-pill,
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-pill,
[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-dock[data-open] .kode-subagents-pill{
  --kode-pill-bg:rgba(255,255,255,.86);
  --kode-pill-seam:#ffffff;
  background:var(--kode-pill-bg);
  box-shadow:0 6px 16px rgba(15,23,42,.10),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-subagents-pill,
body[data-ds-dark-theme][data-kode-scene-motion] .kode-subagents-dock[data-open] .kode-subagents-pill,
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-pill,
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-subagents-dock[data-open] .kode-subagents-pill{
  --kode-pill-bg:rgba(20,24,36,.82);
  --kode-pill-seam:#232836;
  box-shadow:0 6px 18px rgba(0,0,0,.34),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene] .kode-subagents-pill:not([data-pill-state=running]):not([data-pill-state=awaiting]):not([data-pill-state=done]):not([data-pill-state=failed]){
  border-color:var(--kode-float-border,rgba(15,23,42,.12));
}
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-internal-message,.kode-relay){
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.74);
  box-shadow:0 8px 24px rgba(15,23,42,.08),var(--kode-float-highlight);
  backdrop-filter:blur(16px) saturate(160%);
  -webkit-backdrop-filter:blur(16px) saturate(160%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-internal-message,.kode-relay){
  background:rgba(20,24,36,.68);
  border-color:var(--kode-float-border,rgba(255,255,255,.18));
  box-shadow:0 10px 28px rgba(0,0,0,.34),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-internal-message,.kode-relay){
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.84);
  box-shadow:0 8px 22px rgba(15,23,42,.08),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-internal-message,.kode-relay){
  background:rgba(20,24,36,.80);
  border-color:rgba(255,255,255,.17);
  box-shadow:0 8px 24px rgba(0,0,0,.34),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule){
  border-radius:999px;
  corner-shape:round;
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.76);
  box-shadow:0 4px 14px rgba(15,23,42,.07),var(--kode-float-highlight);
  backdrop-filter:blur(12px) saturate(160%);
  -webkit-backdrop-filter:blur(12px) saturate(160%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule){
  background:rgba(20,24,36,.66);
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
  box-shadow:0 4px 14px rgba(0,0,0,.28),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule){
  border-radius:999px;
  corner-shape:round;
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.82);
  box-shadow:0 4px 14px rgba(15,23,42,.07),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule){
  background:rgba(20,24,36,.78);
  border-color:rgba(255,255,255,.16);
  box-shadow:0 4px 14px rgba(0,0,0,.28),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-goal-panel{
  background:rgba(255,255,255,.74);
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  border-bottom:none;
  box-shadow:var(--kode-float-highlight);
  backdrop-filter:blur(16px) saturate(160%);
  -webkit-backdrop-filter:blur(16px) saturate(160%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) .kode-goal-panel{
  background:rgba(20,24,36,.68);
  border-color:var(--kode-float-border,rgba(255,255,255,.16));
}
[data-conversation-content][data-kode-scene] .kode-goal-bar[data-goal-status=active] .kode-goal-panel{
  border-color:color-mix(in srgb,var(--kode-goal-state-color) 35%,var(--kode-float-border,var(--dsw-alias-border-l1)));
}
/* Hybrid approval/evolution cards: glass/frosted card body, 100% solid high-contrast embedded <pre> and Approve/Deny CTAs. */
[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card){
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.74);
  box-shadow:0 8px 24px rgba(15,23,42,.09),var(--kode-float-highlight);
  backdrop-filter:blur(16px) saturate(160%);
  -webkit-backdrop-filter:blur(16px) saturate(160%);
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]) :is(.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card){
  background:rgba(20,24,36,.68);
  border-color:var(--kode-float-border,rgba(255,255,255,.18));
  box-shadow:0 10px 28px rgba(0,0,0,.36),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card){
  border:1px solid var(--kode-float-border,rgba(15,23,42,.12));
  background:rgba(255,255,255,.88);
  box-shadow:0 8px 24px rgba(15,23,42,.09),var(--kode-float-highlight);
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card){
  background:rgba(20,24,36,.84);
  border-color:rgba(255,255,255,.18);
  box-shadow:0 10px 28px rgba(0,0,0,.36),var(--kode-float-highlight);
}
[data-conversation-content][data-kode-scene] .kode-permission-card>pre,
[data-conversation-content][data-kode-scene] .kode-pa-evo-card pre{
  background:var(--dsw-alias-bg-layer-1,#f1f5f9);
  border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,.14));
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene] .kode-permission-card>pre,
body[data-ds-dark-theme] [data-conversation-content][data-kode-scene] .kode-pa-evo-card pre{
  background:#0e1118;
  border-color:rgba(255,255,255,.14);
}
[data-conversation-content][data-kode-scene] .kode-permission-actions button{
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
/* V-Final P0: Content typography (14/24 prose, 12/19 code) and de-boxed surfaces. */
[data-conversation-content] [data-markdown-variant]:not([data-markdown-variant="compact"]){font-size:var(--dsh-content-font-size,14px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}
.kode-file-code,.kode-native-output,.kode-session-naming-rule,[data-conversation-content] pre,[data-conversation-content] pre code{font-size:var(--dsh-code-font-size,12px);line-height:calc(19px + var(--dsh-code-font-delta,0px))}
.kode-file-code,.kode-internal-message,.kode-permission-card{border-color:transparent;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.kode-settings-page .kode-settings-card{box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.kode-settings-card>.kode-integration-row{min-height:44px}
.kode-bot-nav-count{font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
@media(prefers-reduced-motion:reduce){
  .kode-pg-island,.kode-pg-tools::before,.kode-pg-seg-btn,.kode-pg-glass-btn,.kode-pg-crumb,.kode-pg-slot button,[data-conversation-content][data-kode-scene] [data-composer-seat] [data-composer-card]{transition:none}
}
@media(prefers-reduced-transparency:reduce){
  body,html[data-platform='darwin'] body,body[data-ds-dark-theme],html[data-platform='darwin'] body[data-ds-dark-theme]{--dsw-menu-backdrop-filter:none;--dsw-mask-blur:none;--dsw-menu-surface-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-menu:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-alias-menu-group-header-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-fill:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-hover:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-module-platform));--dsw-specific-sidebar-glass-collapsed-fill:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-collapsed-hover:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-module-platform))}
  div[data-menu-material],:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] div[data-menu-material]{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));backdrop-filter:none;-webkit-backdrop-filter:none}
  aside[data-session-panel],[data-chat-aside] [data-session-panel],:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),:is(body,body[data-ds-dark-theme])[data-kode-scene-motion][data-kode-scene-glass="snapshot"] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),:is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]){background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) [data-composer-seat] [data-composer-card],
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card{background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-preview,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-preview,body[data-kode-scene-motion] .kode-preview) .kode-preview-glass{background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,[data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,.kode-internal-message,.kode-relay,.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule,.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card),:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] :is(.kode-subagents-panel,.kode-subagents-pill),body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,.kode-internal-message,.kode-relay,.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule,.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card)){--kode-pill-bg:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-goal-panel,:is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion]) [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) .kode-goal-panel){background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-bot-settings-topbar,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-bot-settings-topbar){background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base));backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-bot-settings-topbar,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-bot-settings-topbar).has-banner.is-gradient{background:var(--kode-bot-banner-bg);background-color:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base))}
  .kode-memory-batch-bar.is-floating{background:var(--kode-mem-elevated,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base)));backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-bot-row.has-banner .kode-pending-badge,.kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],.kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 88%,#f59e0b);backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge,body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 84%,#f7ad31)}
  .kode-bot-row.has-banner .kode-bot-badge{background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 92%,#0f172a);backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-bot-badge{background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 86%,#ffffff)}
  .kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 88%,#22c55e);backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 84%,#22c55e)}
  .kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin,body[data-ds-dark-theme] .kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin,.kode-bot-avatar-frame{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}
  :is(.kode-settings-mask,body[data-kode-scene-motion] .kode-settings-mask){background:var(--dsw-alias-bg-mask-3,rgba(0,0,0,.48));backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-loading-cover{background:var(--dsw-alias-bg-base,Canvas)}
  :is(.kode-import-toolbar,.kode-cap-scope-zone,.kode-mem-sections.is-meta){background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base))}
  .kode-memory-diff-box .kode-mem-sections{background:var(--dsw-alias-bg-base)}
  .kode-mem-codeblock-foldbar{background:var(--kode-mem-code-head-bg,var(--dsw-alias-bg-module-platform))}
  .kode-account-qr[data-state=scanned] .kode-account-qr-frame::after{background:var(--dsw-static-neutral-00,#ffffff)}
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) :is([data-phase],[data-conversation-content][data-kode-scene][data-kode-scene-motion]) :is(.kode-pg-island:not(.kode-pg-tools),.kode-pg-island.kode-pg-left,.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]),
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) :is([data-phase],[data-conversation-content][data-kode-scene][data-kode-scene-motion]) .kode-pg-tools::before{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  html:not([data-windows-titlebar]) :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
}
@media(prefers-contrast:more){
  :root,body,html[data-platform='darwin'] body,body[data-ds-dark-theme],html[data-platform='darwin'] body[data-ds-dark-theme]{--kode-a11y-border:var(--dsw-alias-appearance-selected-border,color-mix(in srgb,var(--dsw-alias-label-primary) 46%,var(--dsw-alias-bg-base)));--dsw-elevation-stroke-color:var(--kode-a11y-border);--dsw-menu-backdrop-filter:none;--dsw-mask-blur:none;--dsw-menu-surface-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-menu:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-alias-menu-group-header-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-fill:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-hover:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-module-platform));--dsw-specific-sidebar-glass-collapsed-fill:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));--dsw-specific-sidebar-glass-collapsed-hover:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-module-platform))}
  div[data-menu-material],:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] div[data-menu-material]{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  aside[data-session-panel],[data-chat-aside] [data-session-panel],:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),:is(body,body[data-ds-dark-theme])[data-kode-scene-motion][data-kode-scene-glass="snapshot"] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]),:is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene][data-kode-scene-motion] :is(aside[data-session-panel],[data-chat-aside] [data-session-panel]){background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) [data-composer-seat] [data-composer-card],
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-remote-composer-card{background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));background-image:none;border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-preview,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-preview,body[data-kode-scene-motion] .kode-preview) .kode-preview-glass{background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-preview-header,.kode-file-code,.kode-preview-actions :is(button,a),.kode-preview .kode-preview-glass button[aria-pressed=true]{border:1px solid var(--kode-a11y-border);color:var(--dsw-alias-label-primary)}
  .kode-subagents-panel{border:1px solid var(--kode-a11y-border)}
  :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,[data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,.kode-internal-message,.kode-relay,.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule,.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card),:is(body,body[data-ds-dark-theme])[data-kode-scene-motion] :is(.kode-subagents-panel,.kode-subagents-pill),body[data-ds-dark-theme] [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) :is(.kode-subagents-panel,.kode-subagents-panel-head,.kode-subagents-pill,.kode-internal-message,.kode-relay,.kode-dispatch-receipt,.kode-attachment-chip,.kode-memory-ref-notice,.kode-pa-sys-capsule,.kode-permission-card,.kode-pa-evo-card,.kode-pa-action-card)){--kode-pill-bg:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-subagents-pill,.kode-subagents-pill:is([data-pill-state=running],[data-pill-state=awaiting],[data-pill-state=done],[data-pill-state=failed]),.kode-subagents-action,.kode-subagents-stack-overflow{border:1px solid var(--kode-a11y-border)}
  .kode-subagents-group h4,.kode-subagents-group-hint,.kode-subagents-stage,.kode-subagents-time,.kode-subagents-dest-hint{color:var(--dsw-alias-label-secondary);opacity:1}
  :is(.kode-goal-panel,:is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion]) [data-conversation-content][data-kode-scene]:is(:not([data-kode-scene-motion]),[data-kode-scene-motion]) .kode-goal-panel),.kode-goal-bar[data-goal-status=active] .kode-goal-panel{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border);border-bottom:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-goal-status,.kode-goal-icon{color:var(--dsw-alias-label-primary)}
  :is(.kode-bot-settings-topbar,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-bot-settings-topbar),.kode-bot-settings-topbar.has-banner{background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-bot-settings-topbar,[data-conversation-content][data-kode-scene][data-kode-scene-motion] .kode-bot-settings-topbar).has-banner.is-gradient{background:var(--kode-bot-banner-bg);background-color:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base))}
  .kode-bot-settings-topbar.has-banner .kode-bot-brand-sub{color:var(--dsw-alias-label-primary)}
  .kode-memory-batch-bar,.kode-memory-batch-bar.is-floating{background:var(--kode-mem-elevated,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base)));border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-pending-badge,.kode-pending-badge[data-kind=plan-review],.kode-pending-badge[data-kind=question],.kode-bot-row.has-banner .kode-pending-badge,.kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],.kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{border:1px solid #b45309;background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 88%,#f59e0b);color:#92400e;backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-pending-badge,body[data-ds-dark-theme] .kode-pending-badge[data-kind=plan-review],body[data-ds-dark-theme] .kode-pending-badge[data-kind=question],body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge,body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=plan-review],body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-pending-badge[data-kind=question]{border-color:#f7ad31;background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 84%,#f7ad31);color:#fbbf48}
  .kode-bot-badge,.kode-bot-row.has-banner .kode-bot-badge{border:1px solid var(--kode-a11y-border);background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 92%,#0f172a);color:#1e293b;backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-bot-badge,body[data-ds-dark-theme] .kode-bot-row.has-banner .kode-bot-badge{border-color:var(--kode-a11y-border);background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 86%,#ffffff);color:#eef2f9}
  .kode-bot-line[data-bot-state=done] .kode-bot-badge,.kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{border:1px solid #15803d;background:color-mix(in srgb,var(--dsw-alias-bg-base,#ffffff) 88%,#22c55e);color:#166534;backdrop-filter:none;-webkit-backdrop-filter:none}
  body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done] .kode-bot-badge,body[data-ds-dark-theme] .kode-bot-line[data-bot-state=done]>.kode-bot-row.has-banner .kode-bot-badge{border-color:#4ed17e;background:color-mix(in srgb,var(--dsw-alias-bg-base,#141518) 84%,#22c55e);color:#6ee7a0}
  .kode-bot-pin,.kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin,body[data-ds-dark-theme] .kode-bot-line:has(>.kode-bot-row.has-banner)>.kode-bot-pin{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border);box-shadow:none;color:var(--dsw-alias-label-primary)}
  .kode-bot-avatar-frame,.kode-bot-line>.kode-bot-row,body[data-ds-dark-theme] .kode-bot-line>.kode-bot-row,.kode-bot-line[data-selected=true]>.kode-bot-row,body[data-ds-dark-theme] .kode-bot-line[data-selected=true]>.kode-bot-row,.kode-bot-line:not([data-selected=true]):is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-row,.kode-bot-line[data-selected=true]:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-row,body[data-ds-dark-theme] .kode-bot-line[data-selected=true]:is([data-bot-state=running],[data-bot-state=delegating])>.kode-bot-row,[data-kode-scene] [data-kode-user-bubble]{border:1px solid var(--kode-a11y-border)}
  .kode-bot-avatar-frame{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}
  :is(.kode-settings-mask,body[data-kode-scene-motion] .kode-settings-mask){background:var(--dsw-alias-bg-mask-3,rgba(0,0,0,.52));backdrop-filter:none;-webkit-backdrop-filter:none}
  :is(.kode-settings-panel,.kode-bot-popover,.kode-notch-cli-popover,.kode-scope-popover,.kode-hub-page .kode-scope-popover,.kode-del-floating-popover,.kode-del-editor,.kode-memory-more-menu,.kode-memory-ref-preview,.kode-voice-capsule,.kode-image-viewer-close,.kode-image-viewer-toolbar,.kode-settings-back-btn,.kode-settings-subtabs,.kode-settings-dsh-signin-card,.kode-bot-settings-nav,.kode-memory-page .kode-memory-toolbar>.kode-settings-nav,.kode-remote-composer-card,.kode-settings-page .kode-settings-card,[data-session-panel],[data-composer-card],.kode-internal-message,.kode-permission-card,.kode-dr-spec-cell,.kode-dr-desc-box,.kode-bp-persona-box,.kode-bp-spec-cell){border:1px solid var(--kode-a11y-border)}
  .kode-settings-shell-header,.kode-del-popover-search,.kode-settings-page .kode-settings-nav.kode-bot-settings-nav{border-bottom:1px solid var(--kode-a11y-border)}
  .kode-settings-rail,.kode-settings-nav-title{border-right:1px solid var(--kode-a11y-border)}
  :is(.kode-settings-rail-group-label,.kode-settings-rail-ext,.kode-settings-crumb-sep,.kode-bot-time,.kode-bot-sub,.kode-bot-line:not([data-selected=true]):not([data-bot-state=running]):not([data-bot-state=delegating]) .kode-bot-sub,[class*="root"]:not([class*="collapsed"]) [class*="panelList"] [class*="panelTrailing"] :is(.kode-bot-badge,.kode-activity-badge),.kode-memory-subtitle,.kode-memory-meta,.kode-del-popover-empty){color:var(--dsw-alias-label-secondary)}
  :is(.kode-field input,.kode-field select,.kode-field textarea,.kode-field-select,.kode-bot-input,.kode-bot-textarea,.kode-notch-cli-trigger,.kode-branch-trigger,.kode-del-select-trigger,.kode-trigger,.kode-del-editor .kode-del-popover-search>input,.kode-memory-search-bar input,.kode-memory-search-bar select,.kode-goal-sidebar textarea){border:1px solid var(--kode-a11y-border)}
  .kode-loading-cover{background:var(--dsw-alias-bg-base,Canvas)}
  :is(.kode-import-toolbar,.kode-cap-scope-zone,.kode-mem-sections.is-meta){background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base));border-color:var(--kode-a11y-border)}
  .kode-memory-diff-box .kode-mem-sections{background:var(--dsw-alias-bg-base);border-color:var(--kode-a11y-border)}
  .kode-mem-codeblock-foldbar{background:var(--kode-mem-code-head-bg,var(--dsw-alias-bg-module-platform));border-top:1px solid var(--kode-a11y-border)}
  .kode-account-qr[data-state=scanned] .kode-account-qr-frame::after{background:var(--dsw-static-neutral-00,#ffffff)}
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) :is([data-phase],[data-conversation-content][data-kode-scene][data-kode-scene-motion]) :is(.kode-pg-island:not(.kode-pg-tools),.kode-pg-island.kode-pg-left,.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"],.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]),
  :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) :is([data-phase],[data-conversation-content][data-kode-scene][data-kode-scene-motion]) .kode-pg-tools::before{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-pg-glass-btn,.kode-pg-seg-btn.is-active,.kode-account-icon-btn,.kode-board-filter-trigger,[data-sidebar-toggle]{border:1px solid var(--kode-a11y-border)}
  .kode-account-icon-btn,.kode-board-filter-trigger,[data-sidebar-toggle]{color:var(--dsw-alias-label-primary)}
  html:not([data-windows-titlebar]) :is(body,body[data-ds-dark-theme],body[data-kode-scene-motion],body[data-ds-dark-theme][data-kode-scene-motion],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]::before{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));background-image:none;border:1px solid var(--kode-a11y-border);backdrop-filter:none;-webkit-backdrop-filter:none}
}
`

    document.head.append(style)
    ctx.effect(() => () => style.remove(), 'kode.agent-styles')
