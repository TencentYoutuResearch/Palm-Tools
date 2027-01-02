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
.kode-preview-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px;margin-bottom:10px;border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-md,8px);background:var(--kode-l2-surface,var(--dsw-alias-bg-module-platform))}
.kode-preview-tab{position:relative;padding:0}
.kode-preview-tab>iframe{display:block}
.kode-preview .kode-preview-glass{position:absolute;z-index:4;top:0;width:max-content;max-width:calc(100% - 16px);box-sizing:border-box;display:grid;gap:8px;margin:0;border-radius:var(--kode-float-radius-card,16px);border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));background:var(--kode-l2-surface,color-mix(in srgb,var(--dsw-alias-bg-module-platform) 86%,transparent));backdrop-filter:blur(20px) saturate(160%);box-shadow:var(--kode-float-shadow,0 8px 24px #0003);opacity:1;transition:opacity 130ms ease}
.kode-preview-glass[inert]{opacity:0;visibility:hidden;pointer-events:none}
.kode-preview-glass .kode-file-path{font-family:monospace;white-space:normal;overflow-wrap:anywhere}
.kode-preview-glass .kode-preview-name :is(small,.kode-preview-ext-tag){margin-inline-start:8px;vertical-align:middle}
.kode-preview-glass .kode-preview-name small{font-size:10px;color:var(--dsw-alias-label-secondary)}
.kode-preview-glass .kode-preview-actions{justify-content:flex-start;flex-wrap:nowrap;overflow-x:auto;padding:2px;margin:0}
.kode-preview .kode-preview-glass button[aria-pressed=true]{border-color:var(--dsw-alias-border-l2)}
.kode-preview-glass button[aria-pressed=true]::before{content:"";width:5px;height:5px;margin-inline-end:5px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
@media(prefers-reduced-motion:reduce){.kode-preview .kode-preview-glass{transition:none}}
@media(prefers-reduced-transparency:reduce){.kode-preview-header,.kode-preview .kode-preview-glass{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));backdrop-filter:none;-webkit-backdrop-filter:none}}
@media(prefers-contrast:more){.kode-preview-header,.kode-preview .kode-preview-glass{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));border:1px solid var(--kode-a11y-border,var(--dsw-alias-border-l2));backdrop-filter:none;-webkit-backdrop-filter:none}}
.kode-preview-trail,.kode-preview-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.kode-preview-trail{flex:1 1 160px}
.kode-preview-actions{margin-inline-start:auto;justify-content:flex-end}
.kode-preview button,.kode-preview-actions a{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:28px;margin:0;padding:0 10px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;text-decoration:none;cursor:pointer}
.kode-preview-actions :is(button,a){flex:none;height:28px;min-height:28px;padding:0 10px;line-height:18px;white-space:nowrap;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);box-shadow:none}
.kode-preview .kode-preview-actions button[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-state-business-primary)}
.kode-preview :is(button,a):hover{background:var(--dsw-alias-interactive-bg-hover);color:inherit;text-decoration:none}
.kode-preview :is(button,a,input):focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3d6ff5));outline-offset:1px}
.kode-preview-trail button{max-width:100%;overflow-wrap:anywhere;text-align:start;padding:2px 7px}
.kode-preview-trail button.kode-preview-up{width:28px;min-width:28px;padding:0}
.kode-preview-trail svg,.kode-dir-row svg{width:16px;height:16px;flex:none}
.kode-preview-trail svg,.kode-dir-row .kode-dir-entry-icon{fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round;stroke-linejoin:round}
.kode-preview-name,.kode-file-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-preview-separator,.kode-dir-size,.kode-dir-filter,.kode-file-path{color:var(--dsw-alias-label-secondary)}
.kode-dir-filter{display:inline-flex;align-items:center;gap:6px;width:fit-content;margin:0 0 6px 4px;font-size:12px;line-height:18px;cursor:pointer}
.kode-dir-filter input{margin:0;accent-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-dir-preview .kode-dir-list{list-style:none;margin:0;padding:0}
.kode-dir-preview button.kode-dir-row{width:100%;justify-content:flex-start;gap:8px;min-height:30px;padding:4px 8px;text-align:start}
.kode-dir-size{flex:none;margin-inline-start:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.kode-file-heading{min-width:0;flex:1 1 160px}
.kode-file-heading strong{display:block;font-size:14px}
.kode-file-path{margin-top:3px;font-size:12px}
.kode-file-code{margin:0;padding:12px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform);font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}
.kode-file-media{display:block;max-width:100%;max-height:70vh;margin:0 auto;object-fit:contain;border-radius:var(--dsw-radius-md,8px)}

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
[data-branch-dot=warning]{background:var(--dsw-alias-state-warn-primary,#d97706)}
[data-branch-dot=danger]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-environment-git-toggle .kode-environment-ref{flex-wrap:nowrap;align-items:center;gap:6px}
.kode-environment-hint{flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.kode-environment-hint[data-tone=active],.kode-environment-hint[data-tone=info]{color:var(--dsw-alias-state-business-primary,#2563eb)}
.kode-environment-hint[data-tone=success]{color:var(--dsw-alias-state-success-primary,#16a34a)}
.kode-environment-hint[data-tone=warning]{color:var(--dsw-alias-state-warn-primary,#d97706)}
.kode-environment-hint[data-tone=danger]{color:var(--dsw-alias-state-error-primary,#dc2626)}
.kode-environment-chevron{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:transform 160ms ease}
.kode-environment-git-toggle[aria-expanded=true]>.kode-environment-chevron{transform:rotate(180deg)}
.kode-branch-detail-nest.kode-session-worktree-status{padding:2px 6px 5px 15px}
.kode-branch-detail-path{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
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
.kode-dispatch-receipt[data-state=error],.kode-dispatch-receipt[data-state=failed]{color:var(--dsw-alias-state-error-primary,#d1453b)}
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
.kode-subagents-pill[data-pill-state=awaiting]{--kode-aura-color:var(--dsw-alias-state-warn-primary,#d97706);--kode-aura-glint:#fde68a}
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
.kode-subagents-stack-fallback{position:relative;display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;border-radius:50%;corner-shape:round;border:.5px solid rgba(15,23,42,.12);background:rgba(15,23,42,.08);color:var(--dsw-alias-label-primary)}
.kode-subagents-stack-dot{position:absolute;right:-1.5px;bottom:-1.5px;width:6px;height:6px;border-radius:50%;corner-shape:round;z-index:4;pointer-events:none;box-shadow:0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack-dot[data-st=running]{background:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);animation:kode-avatar-dot-breathe 3200ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=running]{background:#5596ff}
.kode-subagents-stack-dot[data-st=awaiting]{background:var(--kode-pill-seam,var(--kode-pill-bg));box-shadow:inset 0 0 0 1.6px var(--dsw-alias-state-warn-primary,#d97706),0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg));animation:kode-beacon-double-dot 2000ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=awaiting]{box-shadow:inset 0 0 0 1.6px var(--dsw-static-amber-400,#f7ad31),0 0 0 1.35px var(--kode-pill-seam,var(--kode-pill-bg))}
.kode-subagents-stack-dot[data-st=done]{background:var(--dsw-alias-state-success-primary,#16a34a);animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=done]{background:var(--dsw-alias-state-success-secondary,#4ed17e)}
.kode-subagents-stack-dot[data-st=failed]{background:var(--dsw-alias-state-error-primary,#dc2626)}
body[data-ds-dark-theme] .kode-subagents-stack-dot[data-st=failed]{background:#ef4444}
.kode-subagents-stack-overflow{position:relative;z-index:0;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:20px;height:20px;padding:0 5px;margin-left:-4px;border:1px solid rgba(15,23,42,.16);border-radius:999px;corner-shape:round;background:rgba(15,23,42,.09);color:var(--dsw-alias-label-primary);box-shadow:none;font-size:10px;font-weight:700;line-height:1}
.kode-motion-paused .kode-subagents-aura-rim,.kode-motion-paused .kode-subagents-aura-rim::before,.kode-motion-paused .kode-subagents-aura-rim::after,.kode-motion-paused .kode-subagents-aura-wash,.kode-motion-paused .kode-subagents-aura-wash::before,.kode-motion-paused .kode-subagents-stack-dot,.kode-motion-paused .kode-subagents-panel{animation-play-state:paused !important}
/* Proposal A popover panel: single-source 32px avatar status, sticky summary header + 1.5px top semantic hairline, compact sub-info tags, and hover fade-cover action. */
.kode-subagents-panel{--kode-st-running:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#3b71e8);--kode-st-awaiting:var(--dsw-alias-state-warn-primary,#d97706);--kode-st-done:var(--dsw-alias-state-success-primary,#16a34a);--kode-st-failed:var(--dsw-alias-state-error-primary,#dc2626);--kode-row-seam:var(--dsw-alias-bg-layer-1);position:absolute;bottom:calc(100% + 4px);left:50%;transform:translateX(-50%);z-index:5;box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-width:calc(100vw - 32px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--kode-float-border,var(--dsw-alias-border-l1));border-radius:var(--kode-float-radius-card,16px);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--kode-float-card-shadow,0 12px 34px color-mix(in srgb,#000 18%,transparent));animation:kode-subagents-panel-in 160ms cubic-bezier(.22,1,.36,1) both}
body[data-ds-dark-theme] .kode-subagents-panel{--kode-st-running:#5596ff;--kode-st-awaiting:var(--dsw-static-amber-400,#f7ad31);--kode-st-done:var(--dsw-alias-state-success-secondary,#4ed17e);--kode-st-failed:#ef4444;box-shadow:var(--kode-float-card-shadow,0 14px 38px color-mix(in srgb,#000 46%,transparent))}
.kode-subagents-panel::before{content:"";position:absolute;left:16px;right:16px;top:0;height:1.5px;border-radius:99px;pointer-events:none;z-index:3;opacity:.78;background:var(--kode-panel-accent,transparent)}
.kode-subagents-panel[data-agg=running]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-running),transparent)}
.kode-subagents-panel[data-agg=awaiting]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-awaiting),transparent)}
.kode-subagents-panel[data-agg=failed]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-failed),transparent)}
.kode-subagents-panel[data-agg=done]{--kode-panel-accent:linear-gradient(90deg,transparent,var(--kode-st-done),transparent)}
@keyframes kode-subagents-panel-in{from{opacity:0;transform:translateX(-50%) translateY(6px) scale(.985)}to{opacity:1;transform:translateX(-50%) translateY(0) scale(1)}}
.kode-subagents-panel-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 12px 8px;border-bottom:1px solid rgba(15,23,42,.09);background:rgba(255,255,255,.18);backdrop-filter:none;-webkit-backdrop-filter:none}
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
.kode-goal-panel{display:flex;flex-wrap:wrap;align-items:center;gap:8px;box-sizing:border-box;width:100%;min-height:36px;padding:4px 12px;border:.5px solid var(--kode-float-border,var(--dsw-alias-border-l1));border-bottom:none;border-radius:var(--kode-float-radius-card,16px) var(--kode-float-radius-card,16px) 0 0;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter)}
.kode-goal-status{align-self:flex-start;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kode-goal-objective{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer}
.kode-goal-objective:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;border-radius:var(--dsw-radius-xs,4px)}
.kode-goal-actions{display:flex;align-items:center;gap:4px;flex:none;margin-left:auto}
.kode-goal-icon{display:grid;place-items:center;box-sizing:border-box;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-goal-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-goal-icon:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.kode-goal-icon:disabled{cursor:default;opacity:.45}
.kode-goal-leading{display:grid;place-items:center;flex:none;color:var(--kode-goal-state-color)}
.kode-goal-bar[data-goal-status=active]{--kode-goal-state-color:var(--dsw-alias-state-business-primary)}
.kode-goal-bar[data-goal-status=complete]{--kode-goal-state-color:var(--dsw-alias-state-success-primary)}
.kode-goal-bar:is([data-goal-status=blocked],[data-goal-status=usageLimited],[data-goal-status=budgetLimited]){--kode-goal-state-color:var(--dsw-alias-state-warn-primary)}
.kode-goal-bar[data-goal-status=active] .kode-goal-panel{border-color:color-mix(in srgb,var(--kode-goal-state-color) 35%,var(--dsw-alias-border-l1))}
.kode-goal-sidebar{display:flex;flex-direction:column;gap:12px;box-sizing:border-box;height:100%;padding:12px;overflow:auto;color:var(--dsw-alias-label-primary)}
.kode-goal-sidebar form{display:flex;flex-direction:column;gap:12px;flex:1;min-height:0}
.kode-goal-sidebar textarea{box-sizing:border-box;width:100%;min-height:180px;flex:1;resize:vertical;padding:10px 12px;border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);font:inherit;line-height:1.6}
.kode-goal-sidebar textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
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
.kode-import-dialog{--kode-dialog-min:680px;--kode-dialog-max:960px;--kode-import-accent:var(--dsw-alias-state-business-primary,#4176e6);--kode-import-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--kode-import-warn-soft:color-mix(in srgb,var(--kode-import-warn) 12%,transparent);--kode-import-error:var(--dsw-alias-state-error-primary,#ec1313);--kode-import-error-soft:color-mix(in srgb,var(--kode-import-error) 10%,transparent);--kode-import-surface:#fcfdff;--kode-import-thead-bg:#f3f6fb;--kode-import-border:rgba(15,23,42,.12);--kode-import-shadow:0 24px 60px rgba(15,23,42,.16),0 4px 16px rgba(15,23,42,.07),inset 0 1px 0 rgba(255,255,255,.96);--dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-module-platform:#f3f6fb;--dsw-alias-border-l2:rgba(15,23,42,.09);--dsw-alias-border-l3:rgba(15,23,42,.14);--dsw-alias-border-l4:rgba(15,23,42,.16);--dsw-alias-label-secondary:#434b59;--dsw-alias-interactive-bg-hover:rgba(15,23,42,.05);--dsw-alias-interactive-bg-active:rgba(15,23,42,.09);--dsw-specific-sidebar-nav-item-active:rgba(15,23,42,.07);max-height:min(660px,calc(100dvh - 48px),100%)}
body[data-ds-dark-theme] .kode-import-dialog{--kode-import-surface:#161a26;--kode-import-thead-bg:#1c2130;--kode-import-border:rgba(186,214,255,.20);--kode-import-shadow:0 28px 68px rgba(0,0,0,.52),0 6px 20px rgba(0,0,0,.28),inset 0 1px 0 rgba(214,232,255,.24);--dsw-alias-bg-layer-1:#1e2436;--dsw-alias-bg-module-platform:#1c2130;--dsw-alias-border-l2:rgba(203,218,242,.12);--dsw-alias-border-l3:rgba(203,218,242,.18);--dsw-alias-border-l4:rgba(203,218,242,.22);--dsw-alias-label-secondary:#cfd6e4;--dsw-alias-interactive-bg-hover:rgba(255,255,255,.06);--dsw-alias-interactive-bg-active:rgba(255,255,255,.12);--dsw-specific-sidebar-nav-item-active:rgba(255,255,255,.10)}
.kode-import-dialog.kode-import-dialog{box-sizing:border-box;width:min(960px,calc(100vw - 48px));min-width:min(var(--kode-dialog-min),100%);max-width:min(var(--kode-dialog-max),100%);gap:0;padding:0;background:var(--kode-import-surface);background-image:none;border:1px solid var(--kode-import-border);box-shadow:var(--kode-import-shadow);backdrop-filter:none;-webkit-backdrop-filter:none}
html body[data-kode-scene-glass="snapshot"] .kode-import-dialog.kode-import-dialog{background-color:#fcfdff;background-image:var(--kode-glass-noise,none),linear-gradient(rgba(252,253,255,.90),rgba(252,253,255,.90)),var(--kode-glass-blurred-poster,none);background-position:0 0,0 0,center;background-size:120px 120px,100% 100%,cover;background-repeat:repeat,no-repeat,no-repeat;background-origin:border-box;background-blend-mode:soft-light,normal,normal;border-color:rgba(15,23,42,.13);box-shadow:0 26px 64px rgba(15,23,42,.18),0 4px 16px rgba(15,23,42,.08),inset 0 1px 0 rgba(255,255,255,.96);backdrop-filter:none;-webkit-backdrop-filter:none}
html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-import-dialog.kode-import-dialog{background-color:#161a26;background-image:var(--kode-glass-noise,none),linear-gradient(rgba(18,22,34,.88),rgba(18,22,34,.88)),var(--kode-glass-blurred-poster,none);background-position:0 0,0 0,center;background-size:120px 120px,100% 100%,cover;background-repeat:repeat,no-repeat,no-repeat;background-origin:border-box;background-blend-mode:soft-light,normal,normal;border-color:rgba(186,214,255,.24);box-shadow:0 28px 70px rgba(0,0,0,.52),0 6px 20px rgba(0,0,0,.28),inset 0 1px 0 rgba(214,232,255,.26);backdrop-filter:none;-webkit-backdrop-filter:none}
html body [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"],html body[data-kode-scene-motion] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]{--kode-modal-mask:rgba(15,23,42,.22);backdrop-filter:none;-webkit-backdrop-filter:none}
html body[data-ds-dark-theme] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"],html body[data-ds-dark-theme][data-kode-scene-motion] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]{--kode-modal-mask:rgba(6,10,18,.48)}
html body [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]::after,html body[data-kode-scene-motion] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]::after{background:var(--kode-modal-mask,rgba(15,23,42,.22))}
html body[data-ds-dark-theme] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]::after,html body[data-ds-dark-theme][data-kode-scene-motion] [role="presentation"]:has(>.kode-import-dialog)>[class$="_mask"]::after{background:var(--kode-modal-mask,rgba(6,10,18,.48))}
.kode-import-dialog-content{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}
.kode-import-dialog-content>:last-child:not(:first-child){flex:1 1 auto;min-height:0;margin-top:12px;padding:0;overflow:hidden}
.kode-import-shell{display:flex;flex-direction:column;flex:1 1 auto;width:100%;min-height:0;min-width:0;overflow:hidden;box-sizing:border-box;container-type:inline-size}
.kode-import-tabs{display:flex;align-items:center;gap:16px;min-width:0;max-width:100%;box-sizing:border-box;padding:0 24px;border-bottom:1px solid var(--dsw-alias-border-l2);overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;flex:none}
.kode-import-tabs::-webkit-scrollbar{display:none}
.kode-import-tab{position:relative;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 2px;border:0;border-radius:var(--dsw-radius-xs,4px) var(--dsw-radius-xs,4px) 0 0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;flex:none;cursor:pointer;transition:color 120ms ease}
.kode-import-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.kode-import-tab[data-active=true]{background:transparent;color:var(--dsw-alias-label-primary);font-weight:500}
.kode-import-tab[data-active=true]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-label-primary)}
.kode-import-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-2px}
.kode-import-tab:disabled{opacity:.4;cursor:not-allowed}
.kode-import-tab-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}
.kode-import-tab-name{overflow:hidden;text-overflow:ellipsis;max-width:140px}
.kode-import-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-width:0;box-sizing:border-box;padding:12px 24px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--kode-import-surface);flex:none}
html body[data-kode-scene-glass="snapshot"] .kode-import-dialog .kode-import-toolbar{background:transparent}
.kode-import-toolbar:first-child{border-top:1px solid var(--dsw-alias-border-l2)}
.kode-import-search{position:relative;flex:1 1 240px;min-width:180px;display:flex;align-items:center}
.kode-import-search-field{width:100%;min-width:0}
.kode-import-search-field>:first-child{padding-right:30px}
.kode-import-search input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
.kode-import-kbd{position:absolute;right:8px;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:1;pointer-events:none}
.kode-import-filters{flex:none;max-width:100%}
.kode-import-banner{display:flex;align-items:center;gap:8px;margin:8px 24px;padding:8px 12px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);flex:none}
.kode-import-banner>svg,.kode-import-banner>button{flex:none}
.kode-import-banner[data-tone=warn]{background:var(--kode-import-warn-soft);border:.5px solid color-mix(in srgb,var(--kode-import-warn) 34%,transparent)}
.kode-import-banner[data-tone=warn]>svg{color:var(--kode-import-warn)}
.kode-import-banner[data-tone=error]{background:var(--kode-import-error-soft);border:.5px solid color-mix(in srgb,var(--kode-import-error) 36%,transparent)}
.kode-import-banner[data-tone=error]>svg{color:var(--kode-import-error)}
.kode-import-banner-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.kode-import-table-wrap{display:flex;flex-direction:column;flex:1 1 auto;min-height:200px;min-width:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin}
.kode-import-thead,.kode-import-row,.kode-import-skel-row{display:grid;grid-template-columns:minmax(0,1.9fr) minmax(160px,1.1fr) 96px 84px 96px;align-items:center;gap:12px;padding:0 24px;box-sizing:border-box;min-width:0}
.kode-import-thead>*,.kode-import-row>*,.kode-import-skel-row>*{min-width:0;overflow:hidden}
.kode-import-thead{position:sticky;top:0;z-index:2;height:32px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--kode-import-thead-bg);font-size:11px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary);flex:none}
html body[data-kode-scene-glass="snapshot"] .kode-import-dialog .kode-import-thead{background:rgba(241,245,252,.92)}
html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-import-dialog .kode-import-thead{background:rgba(14,18,29,.92)}
.kode-import-col-head{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-col-head.is-right{text-align:right}
.kode-import-sort-btn{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;overflow:hidden;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;white-space:nowrap;cursor:pointer}
.kode-import-sort-btn>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.kode-import-sort-btn:hover{color:var(--dsw-alias-label-primary)}
.kode-import-sort-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--kode-import-accent));outline-offset:-1px;border-radius:var(--dsw-radius-xs,4px)}
.kode-import-sort-btn.is-right{justify-content:flex-end;width:100%}
.kode-import-sort-arrow{flex:none;color:var(--kode-import-accent);font-size:11px;line-height:1}
.kode-import-tbody{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}
.kode-import-row{width:100%;height:44px;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent;cursor:pointer;transition:background 90ms ease}
.kode-import-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.kode-import-row[data-active=true]{background:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-interactive-bg-active))}
.kode-import-cell-title{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden}
.kode-import-row-title{flex:1 1 auto;min-width:0;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-tag{gap:4px;max-width:48%;overflow:hidden;flex:0 0 auto}
.kode-import-dialog .kode-import-tag[data-tone=success]{color:#0b5227;background:rgba(22,163,74,.12)}
.kode-import-dialog .kode-import-tag[data-tone=info]{color:#123c99;background:rgba(37,99,235,.11)}
.kode-import-dialog .kode-import-tag[data-tone=warning]{color:#703200;background:rgba(217,119,6,.13)}
body[data-ds-dark-theme] .kode-import-dialog .kode-import-tag[data-tone=success]{color:#86f7b5;background:rgba(22,163,74,.22)}
body[data-ds-dark-theme] .kode-import-dialog .kode-import-tag[data-tone=info]{color:#a5ceff;background:rgba(37,99,235,.22)}
body[data-ds-dark-theme] .kode-import-dialog .kode-import-tag[data-tone=warning]{color:#fde047;background:rgba(217,119,6,.22)}
.kode-import-live-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}
.kode-import-cell-cwd{display:flex;align-items:center;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;line-height:18px}
.kode-import-cwd-parent{flex:0 1 auto;min-width:0;max-width:38%;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary)}
.kode-import-cwd-leaf{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary);font-weight:500}
.kode-import-cell-id{min-width:0;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-cell-time{min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-import-cell-act{display:flex;justify-content:flex-end;min-width:0;overflow:hidden}
.kode-import-row-btn{max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none}
.kode-import-skeleton{display:flex;flex-direction:column}
.kode-import-skel-row{height:44px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.kode-import-skel-right{display:flex;justify-content:flex-end}
.kode-import-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:180px;padding:28px 24px;gap:12px}
.kode-import-empty-icon{color:var(--kode-import-error)}
.kode-import-empty-title{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);max-width:420px}
.kode-import-empty-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.kode-import-detail-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;padding:10px 24px;box-sizing:border-box;border-top:1px solid var(--dsw-alias-border-l2);background:var(--kode-import-surface);flex:none;min-width:0}
html body[data-kode-scene-glass="snapshot"] .kode-import-dialog .kode-import-detail-bar{background:transparent}
.kode-import-detail-fields{display:flex;align-items:center;gap:12px;flex:1 1 auto;min-width:0;overflow:hidden}
.kode-import-detail-item{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.kode-import-detail-item.is-cwd{flex:1 1 280px;min-width:0}
.kode-import-detail-item.is-id{flex:0 1 260px;min-width:120px}
.kode-import-detail-item>svg{flex:none;color:var(--dsw-alias-label-secondary)}
.kode-import-detail-label{flex:none;font-size:11px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.kode-import-detail-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);user-select:text}
.kode-import-detail-sep{width:1px;height:14px;background:var(--dsw-alias-border-l2);flex:none}
.kode-import-copy-btn{flex:none;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.kode-import-copy-btn[data-copied=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-active)}
.kode-import-detail-empty{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kode-import-detail-right{display:inline-flex;align-items:center;gap:8px;flex:none;margin-left:auto}
.kode-import-count{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-import-more-btn{flex:none;white-space:nowrap}
@container(max-width:740px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.7fr) minmax(130px,1fr) 76px 92px;gap:10px;padding:0 24px}.kode-import-col-id{display:none}}
@container(max-width:680px){.kode-import-detail-bar{flex-wrap:wrap;gap:6px 10px}.kode-import-detail-fields{flex:1 1 100%;flex-wrap:wrap;gap:6px 12px}.kode-import-detail-item.is-cwd{flex:1 1 220px;min-width:0}.kode-import-detail-item.is-id{flex:1 1 180px;min-width:0}.kode-import-detail-sep{display:none}}
@container(max-width:560px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 84px;gap:8px;padding:0 16px}.kode-import-col-id,.kode-import-col-time{display:none}.kode-import-tabs,.kode-import-toolbar,.kode-import-detail-bar{padding-left:16px;padding-right:16px}.kode-import-banner{margin-left:16px;margin-right:16px}}
@media(max-width:720px){.kode-import-thead,.kode-import-row,.kode-import-skel-row{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 84px;gap:8px;padding:0 16px}.kode-import-col-id,.kode-import-col-time{display:none}.kode-import-tabs,.kode-import-toolbar,.kode-import-detail-bar{padding-left:16px;padding-right:16px}.kode-import-banner{margin-left:16px;margin-right:16px}.kode-import-detail-bar{flex-wrap:wrap;gap:6px 10px}.kode-import-detail-fields{flex:1 1 100%;flex-wrap:wrap;gap:6px 12px}.kode-import-detail-item.is-cwd{flex:1 1 220px;min-width:0}.kode-import-detail-item.is-id{flex:1 1 180px;min-width:0}.kode-import-detail-sep{display:none}}
@media(min-width:1440px){.kode-import-dialog{--kode-dialog-max:1040px;max-height:min(740px,calc(100dvh - 64px),100%)}.kode-import-dialog.kode-import-dialog{width:min(1040px,calc(100vw - 48px))}}
@media(max-width:600px){.kode-import-dialog.kode-import-dialog{width:100%;min-width:0}}
@media(prefers-reduced-transparency:reduce){html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog{background:var(--dsw-alias-bg-layer-2);background-image:none;box-shadow:var(--dsw-elevation-prominent,0 0 0 .5px var(--dsw-alias-border-l3),0 3px 8px 0 rgba(0,0,0,.04),0 0 20px 0 rgba(0,0,0,.05));backdrop-filter:none;-webkit-backdrop-filter:none}html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog :is(.kode-import-toolbar,.kode-import-detail-bar){background:var(--dsw-alias-bg-layer-2)}html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog .kode-import-thead{background:var(--dsw-alias-bg-module-platform)}}
@media(prefers-contrast:more){html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"],body[data-kode-scene-motion][data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-motion][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog{--dsw-alias-border-l2:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)));--dsw-alias-border-l3:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)));--dsw-alias-border-l4:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)));background:var(--dsw-alias-bg-layer-2);background-image:none;border:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)));box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog :is(.kode-import-toolbar,.kode-import-detail-bar){background:var(--dsw-alias-bg-layer-2);border-color:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)))}html :is(body,body[data-ds-dark-theme],body[data-kode-scene-glass="snapshot"],body[data-ds-dark-theme][data-kode-scene-glass="snapshot"]) .kode-import-dialog.kode-import-dialog .kode-import-thead{background:var(--dsw-alias-bg-module-platform);border-color:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,var(--dsw-alias-label-primary)))}}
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
  // @include styles-scene-sidebar.css
  // @include styles-settings.css
  // @include styles-partner.css
  // @include styles-ui-primitives.css
`

    document.head.append(style)
    ctx.effect(() => () => style.remove(), 'kode.agent-styles')
