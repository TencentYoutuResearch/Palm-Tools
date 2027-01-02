  // Embedded in Kode desktop (kode.extension/v1 view): Kode hides its own
  // chrome, so the action to return to its terminals lives in Kode settings.
  const kodeEmbedded = () => !!globalThis.document?.documentElement?.hasAttribute?.('data-kode-embed') && typeof globalThis.window?.kodeHost?.request === 'function'
  const startupMarks = new Set()
  const startupSettledCallbacks = new Set()
  let startupSettled = false
  function flushDshStartupSettled() {
    if (startupSettled) return
    startupSettled = true
    for (const fn of [...startupSettledCallbacks]) {
      startupSettledCallbacks.delete(fn)
      try { fn() } catch { /* background startup listener */ }
    }
  }
  function markDshStartup(stage, details = '') {
    if (startupMarks.has(stage) || !kodeEmbedded() || !globalThis.performance) return
    startupMarks.add(stage)
    window.kodeHost.request('view-diag', { level: 'info', event: 'dsh-startup', message: `${stage} page_ms=${ Math.round(performance.now()) }${details ? ` ${details}` : ''}` })
    if (startupMarks.has('composer-editable') && startupMarks.has('session-directory-complete')) {
      flushDshStartupSettled()
    }
  }
  // Defer non-critical background fetches during embedded desktop cold start
  // so they do not occupy the 6 HTTP/1.1 connection slots needed for session
  // hydration and directory load. Fires as soon as the composer and directory
  // settle, or after fallbackMs (whichever comes first).
  function whenDshStartupSettled(fn, { fallbackMs = 3000 } = {}) {
    if (startupSettled || !kodeEmbedded()) {
      fn()
      return () => {}
    }
    let done = false
    const run = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      startupSettledCallbacks.delete(run)
      fn()
    }
    const timer = setTimeout(run, fallbackMs)
    startupSettledCallbacks.add(run)
    return () => {
      if (done) return
      done = true
      clearTimeout(timer)
      startupSettledCallbacks.delete(run)
    }
  }
  const sidebarIconSize = 18
  const navigationStrokeWidth = 1.0
  const glyph = (d, size = 15) => h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: navigationStrokeWidth * 16 / size, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d }))
  const TERMINAL_GLYPH = 'M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 10h2.5'
  // The KODE. HARNESS brandmark lockup ([{K} Emblem] KODE.), split into transparent layers
  // (1258x448): theme-adaptive ink strokes follow currentColor via mask, red strokes keep #FA1A41.
  const BRAND_LAYER = layer => `/api/kode/avatars/media?type=brand-${layer}&state=idle`
  const HARNESS_PILL_PATH = 'M697.06 61.00H943.46A51.00 51.00 0 0 1 943.46 163.00H697.06A51.00 51.00 0 0 1 697.06 61.00ZM697.06 67.44A44.56 44.56 0 0 0 697.06 156.56H943.46A44.56 44.56 0 0 0 943.46 67.44ZM765.84 132.93L765.81 131.82L751.98 92.00L751.19 91.07L750.32 90.79L740.68 90.95L739.21 93.61L734.24 108.71L727.98 126.00L726.23 131.19L726.14 132.93L727.49 133.39L733.70 133.36L735.01 133.00L735.71 131.98L737.95 125.23L738.59 124.15L739.26 123.73L751.71 123.63L753.03 123.84L753.74 124.51L755.74 130.46L757.20 133.19L764.16 133.41ZM720.56 133.05L720.87 131.20L720.80 92.79L720.37 91.06L713.64 90.78L712.63 91.03L712.38 91.39L712.09 93.14L712.01 107.32L711.54 108.13L710.17 108.40L694.95 108.31L694.55 107.98L694.26 106.53L694.07 91.42L693.56 90.95L692.19 90.79L687.00 90.77L685.84 91.11L685.20 92.80L685.27 130.86L685.61 132.77L687.01 133.34L692.51 133.33L693.97 132.92L694.23 131.20L694.30 117.36L694.47 116.34L694.96 115.76L709.86 115.62L711.32 116.05L712.03 117.38L711.98 131.20L712.26 132.75L712.83 133.25L713.64 133.36L719.52 133.38ZM809.53 91.02L809.02 92.79L809.36 132.93L810.20 133.33L816.07 133.35L817.57 132.93L817.74 108.71L817.96 107.67L818.49 107.46L819.95 109.15L836.11 132.80L837.88 133.37L843.05 133.38L843.75 133.14L844.18 131.20L844.14 93.15L843.71 91.06L842.72 90.77L836.84 90.79L835.90 91.05L835.42 91.86L835.54 115.28L835.43 116.32L834.76 116.85L833.23 115.24L832.43 113.63L817.13 91.20L815.36 90.72ZM907.17 90.78L902.93 90.39L899.12 90.55L896.50 91.06L893.75 92.10L889.70 94.96L888.43 96.46L886.96 99.45L886.59 102.83L886.98 106.53L888.53 109.45L889.87 110.87L892.10 112.45L894.86 113.85L906.43 117.15L908.66 118.73L909.42 120.43L909.54 121.77L909.14 123.05L907.77 124.80L904.98 126.17L902.24 126.43L899.50 126.14L896.85 124.99L895.26 123.48L893.22 119.95L887.01 119.83L885.74 120.13L885.42 121.51L885.82 123.91L887.13 127.10L888.46 128.90L890.04 130.43L892.15 131.78L895.87 133.26L902.93 133.90L909.72 132.96L914.18 130.52L915.58 129.15L916.95 127.40L918.36 124.28L918.65 120.82L918.27 117.75L916.93 114.96L915.30 113.13L913.58 111.74L910.59 110.21L898.80 106.79L896.70 105.42L895.45 103.17L895.58 101.19L897.08 99.22L899.87 97.88L902.35 97.64L904.28 97.85L907.23 99.05L908.76 100.63L909.40 102.42L909.98 102.84L916.43 103.10L917.80 102.48L917.03 98.26L915.29 95.48L913.34 93.63L911.25 92.26ZM945.17 90.83L942.03 90.44L936.50 90.53L931.16 92.14L928.75 93.53L927.17 95.06L925.79 96.79L924.42 99.93L924.14 102.83L924.37 105.81L925.76 108.90L927.32 110.79L929.28 112.30L932.25 113.84L944.18 117.11L946.17 118.59L947.31 120.53L947.32 122.14L945.73 124.68L942.75 126.26L939.96 126.53L937.16 126.27L934.31 124.91L932.72 123.39L931.91 121.43L930.60 119.96L924.73 119.88L923.42 120.13L923.07 121.17L923.23 122.51L924.42 126.16L926.03 128.70L927.59 130.24L929.70 131.60L933.08 133.07L939.96 133.81L946.84 133.07L949.96 131.69L952.23 130.15L954.39 127.82L955.87 124.81L956.25 120.81L955.91 117.47L954.36 114.55L953.01 113.13L951.32 111.71L948.32 110.19L936.75 106.90L934.27 105.22L933.27 103.13L933.35 101.59L934.63 99.40L937.30 97.94L939.97 97.62L942.62 97.94L944.94 99.06L946.15 100.26L947.21 102.31L947.99 102.92L954.15 103.10L955.53 102.79L955.81 102.14L955.69 100.78L954.41 97.55L952.88 95.28L951.31 93.71L949.02 92.22ZM771.22 91.06L770.74 92.83L770.87 131.20L771.11 132.72L772.83 133.34L778.31 133.31L779.75 132.87L780.03 131.55L780.02 119.12L780.45 118.34L781.47 118.10L785.27 118.18L786.64 118.94L794.45 132.92L796.69 133.32L802.56 133.34L803.61 132.98L803.35 131.30L795.70 117.71L796.13 116.63L799.39 114.00L800.64 112.48L802.29 108.99L802.68 104.90L802.46 101.10L801.91 99.15L800.67 96.61L799.24 94.92L797.52 93.52L794.84 92.07L790.70 91.04L782.51 90.72L772.82 90.76ZM879.40 90.86L853.45 90.76L851.83 91.37L851.48 92.79L851.50 131.20L851.63 132.53L852.09 133.07L853.45 133.36L878.70 133.36L879.91 132.92L880.18 131.55L880.14 127.43L879.38 125.85L861.76 125.78L860.70 125.19L860.46 123.94L860.50 117.02L861.05 115.72L877.32 115.50L878.28 114.96L878.47 113.56L878.41 109.44L877.66 108.55L862.10 108.42L860.77 108.03L860.46 106.29L860.47 99.71L860.71 98.83L861.48 98.31L879.34 98.05L879.91 97.28L880.04 96.25L879.98 92.10ZM780.44 110.80L780.00 109.05L780.01 99.74L780.77 98.02L788.12 98.39L790.64 99.04L792.49 100.63L793.63 102.91L793.79 105.94L792.66 108.31L791.47 109.54L788.03 110.91L781.47 111.09ZM746.17 101.48L746.83 102.14L747.41 104.87L750.85 114.62L751.01 116.10L750.67 116.59L749.96 116.73L741.71 116.70L741.04 115.98L741.69 113.06L744.76 102.95L745.44 101.87Z'
  function KodeBrandMark({ size = 30, height = Math.round(size * 224 / 240), className = '' }) {
    return h('span', {
      className: `kode-brand-mark ${className}`.trim(), 'aria-hidden': true,
      style: { width: Math.round(height * 629 / 224), height, '--kode-brand-ink': `url("${BRAND_LAYER('ink')}")` },
    },
    h('span', { className: 'kode-brand-ink' }),
    h('img', { src: BRAND_LAYER('red'), alt: '', draggable: false, loading: 'lazy', decoding: 'async' }))
  }
  const SIDEBAR_BRAND_HEIGHT = 30
  const HARNESS_BADGE_HEIGHT = 14
  function KodeHarnessBadge(height = HARNESS_BADGE_HEIGHT) {
    return h('svg', {
      className: 'kode-harness-badge', viewBox: '645 60 351 104',
      width: Math.round(height * 351 / 104 * 10) / 10, height,
      fill: 'none', 'aria-hidden': true,
    }, h('path', { fill: 'currentColor', fillRule: 'evenodd', clipRule: 'evenodd', d: HARNESS_PILL_PATH }))
  }
  function SidebarBrandMark() {
    return h('span', { className: 'kode-sidebar-brand-mark' },
      h(KodeBrandMark, { height: SIDEBAR_BRAND_HEIGHT }))
  }
  function HeroBrandMark({ size = 34, height = Math.round(size * 1.24), className = '' }) {
    const badgeHeight = Math.round(height * 104 / 224 * 10) / 10
    const gap = Math.max(3, Math.round(height * 19 / 224))
    const width = Math.round(height * 629 / 224 + gap + badgeHeight * 351 / 104)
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
  const RESUME_PROFILE_KEY = 'kode.resumeProfile'
  const IMPORT_GLYPH = 'M8 2.5v7M5.2 6.8 8 9.6l2.8-2.8M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2'
  function ImportNavIcon({ size = sidebarIconSize } = {}) { return glyph(IMPORT_GLYPH, size) }
  function dispatchKodeResumeSession() {
    window.dispatchEvent(new CustomEvent('kode-resume-session', { detail: { global: true, hostId: transport?.current ?? 'local' } }))
  }
  // Intercept sidebar / host requests for 'kode-resume' before layout.selectPanel switches
  // the 'main' slot away from 'conversation', preventing the conversation subtree and its
  // glass-backdrop snapshot poster from tearing down and flashing transparent.
  function interceptKodeResumeSelectPanel(layout) {
    if (typeof layout?.selectPanel !== 'function') return () => {}
    if (layout.selectPanel.__kodeResumeIntercepted) return () => {}
    const ownDescriptor = Object.getOwnPropertyDescriptor(layout, 'selectPanel')
    const original = layout.selectPanel
    const wrapped = function selectPanel(panelId, ...rest) {
      if (panelId === 'kode-resume') {
        const target = this ?? layout
        target.beginNavigation?.()
        dispatchKodeResumeSession()
        if (globalThis.document?.querySelector?.('[data-shortcut-modal="sidebar"][aria-modal="true"]')) {
          target.toggleSidebar?.()
        }
        return
      }
      return original.call(this ?? layout, panelId, ...rest)
    }
    wrapped.__kodeResumeIntercepted = true
    try {
      Object.defineProperty(layout, 'selectPanel', {
        value: wrapped,
        writable: true,
        enumerable: ownDescriptor ? ownDescriptor.enumerable : false,
        configurable: true,
      })
    } catch {
      return () => {}
    }
    return () => {
      if (layout.selectPanel !== wrapped) return
      try {
        if (ownDescriptor) Object.defineProperty(layout, 'selectPanel', ownDescriptor)
        else delete layout.selectPanel
      } catch {}
    }
  }
  // Closed conversations come back through resume, as in Kode's terminals.
  // Kept registered on the 'main' slot as a legacy route fallback.
  function KodeResumePage({ layout }) {
    useEffect(() => {
      dispatchKodeResumeSession()
      layout?.selectPanel(null)
    }, [])
    return null
  }
