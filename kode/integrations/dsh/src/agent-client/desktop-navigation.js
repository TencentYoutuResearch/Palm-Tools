  // Embedded in Kode desktop (kode.extension/v1 view): Kode hides its own
  // chrome, so the way back to its terminals ("Kode 终端") lives in dsh's UI.
  const kodeEmbedded = () => !!globalThis.document?.documentElement?.hasAttribute?.('data-kode-embed') && typeof globalThis.window?.kodeHost?.request === 'function'
  const startupMarks = new Set()
  function markDshStartup(stage, details = '') {
    if (startupMarks.has(stage) || !kodeEmbedded() || !globalThis.performance) return
    startupMarks.add(stage)
    window.kodeHost.request('view-diag', { level: 'info', event: 'dsh-startup', message: `${stage} page_ms=${ Math.round(performance.now()) }${details ? ` ${details}` : ''}` })
  }
  const sidebarIconSize = 18
  const navigationStrokeWidth = 1.0
  const glyph = (d, size = 15) => h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: navigationStrokeWidth * 16 / size, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d }))
  const TERMINAL_GLYPH = 'M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 10h2.5'
  // The KODE. HARNESS brandmark lockup ([KD Symbol] K>DE.), split into transparent layers
  // (824x252): theme-adaptive ink strokes follow currentColor via mask, red strokes keep #F91E37.
  const BRAND_LAYER = layer => `/api/kode/avatars/media?type=brand-${layer}&state=idle`
  const HARNESS_PILL_PATH = 'M452.00 14.50H731.00A21.00 21.00 0 0 1 752.00 35.50V90.50A21.00 21.00 0 0 1 731.00 111.50H452.00A21.00 21.00 0 0 1 431.00 90.50V35.50A21.00 21.00 0 0 1 452.00 14.50ZM459.00 43.00L465.60 43.00L465.60 61.30L485.90 61.30L485.90 43.00L492.50 43.00L492.50 86.00L485.90 86.00L485.90 67.50L465.60 67.50L465.60 86.00L459.00 86.00ZM513.20 43.00L520.80 43.00L535.50 86.00L528.30 86.00L525.00 75.70L509.00 75.70L505.70 86.00L498.50 86.00ZM517.00 50.70L510.80 69.70L523.20 69.70ZM542.00 43.00H559.20A12.30 12.30 0 0 1 564.97 66.16L572.80 86.00H565.30L558.00 67.60H548.60V86.00H542.00ZM548.60 49.10H558.50A6.25 6.25 0 0 1 558.50 61.60H548.60ZM580.00 43.00L587.00 43.00L606.90 75.00L606.90 43.00L613.50 43.00L613.50 86.00L606.50 86.00L586.60 54.00L586.60 86.00L580.00 86.00ZM623.00 43.00L649.50 43.00L649.50 49.20L629.60 49.20L629.60 61.30L647.80 61.30L647.80 67.50L629.60 67.50L629.60 79.80L649.60 79.80L649.60 86.00L623.00 86.00ZM686.40 54.30L679.80 54.30C679.30 50.30 676.10 48.10 671.60 48.10C667.00 48.10 664.00 50.20 664.00 53.50C664.00 56.50 666.40 58.10 672.20 59.50L675.60 60.30C683.50 62.20 687.40 66.10 687.40 73.10C687.40 81.50 681.00 86.70 671.60 86.70C662.20 86.70 656.30 81.70 656.00 73.90L662.70 73.90C663.10 78.30 666.50 80.80 671.70 80.80C676.90 80.80 680.60 78.20 680.60 73.80C680.60 70.30 678.10 68.40 672.00 66.90L668.40 66.00C661.00 64.20 657.30 60.30 657.30 53.90C657.30 46.60 663.30 42.30 671.70 42.30C680.50 42.30 685.90 46.80 686.40 54.30ZM723.90 54.30L717.30 54.30C716.80 50.30 713.60 48.10 709.10 48.10C704.50 48.10 701.50 50.20 701.50 53.50C701.50 56.50 703.90 58.10 709.70 59.50L713.10 60.30C721.00 62.20 724.90 66.10 724.90 73.10C724.90 81.50 718.50 86.70 709.10 86.70C699.70 86.70 693.80 81.70 693.50 73.90L700.20 73.90C700.60 78.30 704.00 80.80 709.20 80.80C714.40 80.80 718.10 78.20 718.10 73.80C718.10 70.30 715.60 68.40 709.50 66.90L705.90 66.00C698.50 64.20 694.80 60.30 694.80 53.90C694.80 46.60 700.80 42.30 709.20 42.30C718.00 42.30 723.40 46.80 723.90 54.30Z'
  function KodeBrandMark({ size = 24, height = Math.round(size * 126 / 136), className = '' }) {
    return h('span', {
      className: `kode-brand-mark ${className}`.trim(), 'aria-hidden': true,
      style: { width: Math.round(height * 824 / 252), height, '--kode-brand-ink': `url("${BRAND_LAYER('ink')}")` },
    },
    h('span', { className: 'kode-brand-ink' }),
    h('img', { src: BRAND_LAYER('red'), alt: '', draggable: false }))
  }
  const SIDEBAR_BRAND_HEIGHT = 18
  const HARNESS_BADGE_HEIGHT = 14
  function KodeHarnessBadge(height = HARNESS_BADGE_HEIGHT) {
    return h('svg', {
      className: 'kode-harness-badge', viewBox: '431 14.5 321 97',
      width: Math.round(height * 321 / 97 * 10) / 10, height,
      fill: 'none', 'aria-hidden': true,
    }, h('path', { fill: 'currentColor', fillRule: 'evenodd', clipRule: 'evenodd', d: HARNESS_PILL_PATH }))
  }
  function SidebarBrandMark() {
    return h('span', { className: 'kode-sidebar-brand-mark' },
      h(KodeBrandMark, { height: SIDEBAR_BRAND_HEIGHT }))
  }
  function HeroBrandMark({ size = 34, height = Math.round(size * 126 / 136), className = '' }) {
    const badgeHeight = Math.round(height * 97 / 126 * 10) / 10
    const gap = Math.max(4, Math.round(height * 20.5 / 126))
    const width = Math.round(height * 824 / 252 + gap + badgeHeight * 321 / 97)
    return h('span', {
      className: `kode-hero-brand-mark ${className}`.trim(),
      role: 'img', 'aria-label': 'KODE. HARNESS',
      style: { width, height, gap },
    },
    h(KodeBrandMark, { height }),
    KodeHarnessBadge(badgeHeight))
  }
  function KodeBrandName() {
    return h('span', { className: 'kode-brand-name kode-brand-name-badge', role: 'img', 'aria-label': 'Harness' },
      KodeHarnessBadge(HARNESS_BADGE_HEIGHT))
  }
  // The view is only hidden after leaving, so the panel would still be open on
  // the next entry and send Kode straight back; return to the conversation once
  // Kode has had time to hide the view.
  const RESUME_PROFILE_KEY = 'kode.resumeProfile'
  const HISTORY_GLYPH = 'M2.8 8a5.2 5.2 0 1 0 1.5-3.7M2.6 2.6v2.6h2.6M8 5.2V8l2 1.4'
  // Closed conversations come back through resume, as in Kode's terminals.
  function KodeResumePage({ layout }) {
    useEffect(() => {
      window.dispatchEvent(new CustomEvent('kode-resume-session', { detail: { global: true, hostId: transport?.current ?? 'local' } }))
      layout?.selectPanel(null)
    }, [])
    return null
  }
