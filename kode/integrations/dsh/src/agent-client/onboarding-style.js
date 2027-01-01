  const SETUP_STYLE = `
  .kode-setup {
    --apple-blue: #007AFF;
    --apple-blue-hover: #0066D6;
    --apple-blue-soft: rgba(0, 122, 255, 0.10);
    --apple-green: #24A148;
    --ink: #1D1D1F;
    --ink-2: #6E6E73;
    --muted: #86868B;
    --hairline: rgba(0, 0, 0, 0.075);
    --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
  position:fixed;inset:0;display:grid;place-items:center;z-index:900; color:var(--ink);font-family:var(--font);background:
      radial-gradient(960px 680px at 12% 18%, rgba(164, 206, 255, 0.85), transparent 62%),
      radial-gradient(880px 640px at 88% 16%, rgba(214, 194, 255, 0.78), transparent 60%),
      radial-gradient(920px 620px at 50% 94%, rgba(255, 224, 204, 0.72), transparent 62%),
      radial-gradient(740px 540px at 74% 82%, rgba(178, 232, 245, 0.65), transparent 60%),
      linear-gradient(135deg, #EBF2FC 0%, #F4F1FA 52%, #FBF3EE 100%); }
  .kode-setup * { box-sizing:border-box;margin:0;padding:0; }
  .kode-setup :is(button,input,select) { font:inherit;background:none;color:inherit;border:0; }
  .kode-setup :is(button,select) {cursor:pointer}
   .kode-setup .mac-window { width: 710px; height: 760px; border-radius: 26px; background: rgba(255, 255, 255, 0.84); backdrop-filter: blur(40px) saturate(180%); -webkit-backdrop-filter: blur(40px) saturate(180%); border: 1px solid rgba(255, 255, 255, 0.92); box-shadow: 0 32px 72px rgba(15, 23, 42, 0.13), 0 4px 16px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.95); display: flex; flex-direction: column; overflow: hidden; }
   body[data-kode-scene-motion] .kode-setup .mac-window { background: rgba(255, 255, 255, 0.95); backdrop-filter: none; -webkit-backdrop-filter: none; }
   .kode-setup .mac-topbar { height: 48px; flex: none; padding: 0 22px; display: flex; align-items: center; justify-content: space-between; }
   .kode-setup .traffic { display: flex; gap: 8px; }
   .kode-setup .traffic i { width: 12px; height: 12px; border-radius: 50%; display: block; background: rgba(0, 0, 0, 0.10); }
   .kode-setup .traffic i.r { background: #FF5F57; }
   .kode-setup .traffic i.y { background: #FEBC2E; }
   .kode-setup .traffic i.g { background: #28C840; }
   .kode-setup .dots { display: flex; gap: 7px; }
   .kode-setup .dots b { width: 6px; height: 6px; border-radius: 50%; background: rgba(0, 0, 0, 0.14); }
   .kode-setup .dots b.active { width: 18px; border-radius: 999px; background: var(--apple-blue); }
   .kode-setup .dots b.done { background: rgba(0, 122, 255, 0.42); }
   .kode-setup .topbar-spacer { width: 52px; }
   .kode-setup .mac-body { flex: 1; padding: 24px 64px 28px; display: flex; flex-direction: column; align-items: center; justify-content: center; }
   .kode-setup .hero-emblem { width: 64px; height: 64px; border-radius: 18px; background: linear-gradient(180deg, #4BA3FF 0%, #007AFF 100%); box-shadow: 0 12px 26px rgba(0, 122, 255, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.45); display: flex; align-items: center; justify-content: center; margin-bottom: 22px; }
   .kode-setup .win-title { font-size: 27px; font-weight: 680; letter-spacing: -0.025em; color: var(--ink); text-align: center; line-height: 1.25; }
   .kode-setup .win-sub { margin-top: 8px; font-size: 14.5px; font-weight: 420; color: var(--ink-2); text-align: center; line-height: 1.45; }
   .kode-setup .mac-footer { height: 76px; flex: none; padding: 0 34px; border-top: 1px solid rgba(0, 0, 0, 0.055); background: rgba(255, 255, 255, 0.48); display: flex; align-items: center; justify-content: space-between; }
   .kode-setup .link-quiet { font-size: 14px; font-weight: 480; color: var(--muted); background: none; border: none; }
   .kode-setup .btn-primary { height: 38px; padding: 0 24px; border-radius: 999px; border: none; background: linear-gradient(180deg, #1E8BFF 0%, #007AFF 100%); color: #FFFFFF; font-size: 14.5px; font-weight: 580; letter-spacing: -0.01em; box-shadow: 0 4px 14px rgba(0, 122, 255, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.25); }
   .kode-setup .cli-stack { width: 492px; margin-top: 34px; display: flex; flex-direction: column; gap: 11px; }
   .kode-setup .cli-card { height: 62px; padding: 0 18px; border-radius: 15px; background: rgba(255, 255, 255, 0.88); border: 1px solid rgba(0, 0, 0, 0.065); box-shadow: 0 2px 8px rgba(15, 23, 42, 0.03); display: flex; align-items: center; justify-content: space-between; }
   .kode-setup .cli-card.is-ready { background: rgba(255, 255, 255, 0.96); border-color: rgba(36, 161, 72, 0.22); }
   .kode-setup .cli-left { display: flex; align-items: center; gap: 14px; }
   .kode-setup .cli-logo { width: 34px; height: 34px; border-radius: 9px; display: flex; align-items: center; justify-content: center; overflow: hidden; background: #F5F5F7; border: 1px solid rgba(0, 0, 0, 0.05); flex: none; }
   .kode-setup .cli-logo img { width: 24px; height: 24px; object-fit: contain; }
   .kode-setup .cli-logo.gemini-bg { background: linear-gradient(135deg, #EBF3FF, #F1ECFF); }
   .kode-setup .cli-logo.cursor-bg { background: #1C1C1E; border-color: rgba(0, 0, 0, 0.14); }
   .kode-setup .cli-name { font-size: 15.5px; font-weight: 580; color: var(--ink); letter-spacing: -0.01em; }
   .kode-setup .status-ready { display: inline-flex; align-items: center; gap: 6px; font-size: 13.5px; font-weight: 580; color: var(--apple-green); }
   .kode-setup .pill-bind { height: 30px; padding: 0 15px; border-radius: 999px; border: none; background: var(--apple-blue-soft); color: var(--apple-blue); font-size: 13px; font-weight: 580; }
   .kode-setup .pill-install { height: 30px; padding: 0 15px; border-radius: 999px; border: 1px solid rgba(0, 0, 0, 0.08); background: rgba(0, 0, 0, 0.03); color: var(--ink-2); font-size: 13px; font-weight: 520; }
   .kode-setup .avatar-hero-wrap { position: relative; width: 118px; height: 118px; border-radius: 50%; padding: 3px; background: linear-gradient(145deg, rgba(0, 122, 255, 0.65), rgba(147, 197, 253, 0.4)); box-shadow: 0 16px 36px rgba(15, 23, 42, 0.16); margin-bottom: 16px; }
   .kode-setup .avatar-hero-wrap img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; display: block; border: 3px solid #FFFFFF; }
   .kode-setup .avatar-dots { display: flex; align-items: center; gap: 14px; margin-bottom: 24px; }
   .kode-setup .av-dot { width: 36px; height: 36px; border-radius: 50%; padding: 2px; background: transparent; border: 1.5px solid rgba(0, 0, 0, 0.08); overflow: hidden; opacity: 0.72; }
   .kode-setup .av-dot.selected { opacity: 1; border: 2.5px solid var(--apple-blue); box-shadow: 0 4px 12px rgba(0, 122, 255, 0.24); }
   .kode-setup .av-dot img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; display: block; }
   .kode-setup .mac-form { width: 446px; margin-top: 30px; border-radius: 16px; background: rgba(255, 255, 255, 0.90); border: 1px solid rgba(0, 0, 0, 0.065); box-shadow: 0 2px 10px rgba(15, 23, 42, 0.03); overflow: hidden; }
   .kode-setup .form-row { height: 48px; padding: 0 18px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(0, 0, 0, 0.055); }
   .kode-setup .form-row:last-child { border-bottom: none; }
   .kode-setup .form-label { font-size: 14.5px; font-weight: 500; color: var(--ink-2); }
   .kode-setup .form-value { display: inline-flex; align-items: center; gap: 8px; font-size: 14.5px; font-weight: 560; color: var(--ink); }
   .kode-setup .form-pill { display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 12px; border-radius: 8px; background: rgba(0, 0, 0, 0.038); font-size: 13.5px; font-weight: 540; color: var(--ink); }
   .kode-setup .form-pill img { width: 16px; height: 16px; object-fit: contain; }
   .kode-setup .chevron { color: #6E6E73; font-size: 12px; margin-left: 2px; }
   .kode-setup .mini-kode-head { width: 56px; height: 56px; border-radius: 50%; padding: 2px; background: rgba(255, 255, 255, 0.95); box-shadow: 0 10px 24px rgba(15, 23, 42, 0.14); margin-bottom: 16px; }
   .kode-setup .mini-kode-head img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; display: block; }
   .kode-setup .mode-grid { width: 512px; margin-top: 28px; display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
   .kode-setup .mode-card { position: relative; height: 132px; padding: 20px 20px 18px; border-radius: 18px; background: rgba(255, 255, 255, 0.86); border: 1.5px solid rgba(0, 0, 0, 0.065); box-shadow: 0 2px 8px rgba(15, 23, 42, 0.025); display: flex; flex-direction: column; justify-content: space-between; }
   .kode-setup .mode-card.selected { background: rgba(255, 255, 255, 0.98); border: 2px solid var(--apple-blue); box-shadow: 0 8px 24px rgba(0, 122, 255, 0.14); }
   .kode-setup .check-badge { position: absolute; top: 14px; right: 14px; width: 22px; height: 22px; border-radius: 50%; background: var(--apple-blue); display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 6px rgba(0, 122, 255, 0.32); }
   .kode-setup .mode-ico { width: 38px; height: 38px; border-radius: 11px; display: flex; align-items: center; justify-content: center; }
   .kode-setup .ico-office { background: rgba(0, 122, 255, 0.12); color: #007AFF; }
   .kode-setup .ico-code { background: rgba(88, 86, 214, 0.12); color: #5856D6; }
   .kode-setup .ico-game { background: rgba(255, 149, 0, 0.13); color: #E08200; }
   .kode-setup .ico-video { background: rgba(255, 45, 85, 0.11); color: #E12D53; }
   .kode-setup .mode-card h3 { font-size: 16.5px; font-weight: 640; color: var(--ink); letter-spacing: -0.015em; }
   .kode-setup .mode-card p { font-size: 12.5px; color: var(--ink-2); margin-top: 3px; }
   .kode-setup .quick-input { width: 512px; height: 44px; margin-top: 18px; padding: 0 18px; border-radius: 999px; background: rgba(255, 255, 255, 0.90); border: 1px solid rgba(0, 0, 0, 0.085); display: flex; align-items: center; justify-content: space-between; font-size: 13.5px; color: var(--muted); box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.03); }
     .kode-setup .mac-window {outline:none;max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);color-scheme:light}
  .kode-setup .mac-body {min-height:0;overflow:auto;justify-content:safe center;padding-inline:clamp(14px,6vw,64px)}
  .kode-setup .mac-body > * {flex:none;max-width:100%}
  .kode-setup .cli-stack {overflow:auto;max-height:300px;transition:max-height .24s ease;scrollbar-width:thin;padding:2px}
  .kode-setup .cli-card {flex:none}
  .kode-setup .cli-stack.expanded {max-height:360px;gap:5px;margin-top:18px}
  .kode-setup .cli-stack.expanded .cli-card {height:40px}
  .kode-setup .cli-stack.expanded .cli-logo {width:28px;height:28px}
  .kode-setup .check-badge {color:white;font-size:14px;font-weight:700}
  .kode-setup .win-sub {overflow-wrap:anywhere}
  .kode-setup .more {margin-top:13px;font-size:13px;color:var(--apple-blue)}
  .kode-setup button:disabled {opacity:.45;cursor:default}
  .kode-setup .mode-card {text-align:start;height:auto;min-height:132px;gap:8px}
  .kode-setup .form-value {width:65%;text-align:end}
  .kode-setup select {max-width:70%;text-overflow:ellipsis}
  .kode-setup .quick-input {color:var(--ink)}
  .kode-setup .error {color:#b52b21;font-size:13px;margin-top:10px;overflow-wrap:anywhere}
  .kode-setup .traffic button {border-radius:50%}
  .kode-setup .key-sheet {width:400px;display:grid;gap:20px;text-align:center}
  .kode-setup .key-sheet :is(input,select) {width:100%;max-width:none;margin:0}
  .kode-setup .cli-logo {font-weight:700;color:#5255ab}
  @media(max-width:520px){.kode-setup .mode-grid {gap:7px}.kode-setup .mode-card {padding:12px}.kode-setup .mac-footer {padding:0 14px}.kode-setup .win-title{font-size:22px}}
  @media(prefers-reduced-transparency:reduce){
    .kode-setup .mac-window,body[data-kode-scene-motion] .kode-setup .mac-window{background:var(--dsw-static-neutral-00,#FFFFFF);backdrop-filter:none;-webkit-backdrop-filter:none}
    .kode-setup .mac-footer{background:var(--dsw-static-neutral-100,#F5F5F7)}
    .kode-setup :is(.cli-card,.cli-card.is-ready,.mac-form,.mode-card,.mode-card.selected,.quick-input,.mini-kode-head){background:var(--dsw-static-neutral-00,#FFFFFF)}
  }
  @media(prefers-contrast:more){
    .kode-setup{--apple-blue:#005BB5;--apple-blue-hover:#004999;--apple-green:#166534;--muted:var(--ink-2);--hairline:rgba(29,29,31,0.48)}
    .kode-setup .mac-window,body[data-kode-scene-motion] .kode-setup .mac-window{background:var(--dsw-static-neutral-00,#FFFFFF);border:1px solid var(--hairline);backdrop-filter:none;-webkit-backdrop-filter:none}
    .kode-setup .mac-footer{background:var(--dsw-static-neutral-100,#F5F5F7);border-top:1px solid var(--hairline)}
    .kode-setup :is(.cli-card,.mac-form,.mode-card,.quick-input,.pill-install,.pill-bind){background:var(--dsw-static-neutral-00,#FFFFFF);border:1px solid var(--hairline)}
    .kode-setup .form-row:not(:last-child){border-bottom:1px solid var(--hairline)}
    .kode-setup .link-quiet{padding:6px 12px;border-radius:999px;border:1px solid var(--hairline);color:var(--ink)}
    .kode-setup .btn-primary{background:var(--apple-blue);border:1px solid #003E80;color:#FFFFFF}
  }
  `
