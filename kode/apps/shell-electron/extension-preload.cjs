const { contextBridge, ipcRenderer, webUtils } = require('electron')
if (process.argv.includes('--kode-dsh-resource-timing')) performance.setResourceTimingBufferSize(1500)

const request = (action, params = {}) => ipcRenderer.invoke('kode:view-request', action, params)
const WALLPAPER_TIMING_STAGES = new Set([
  'session-opened',
  'avatar-library-ready',
  'video-src-set',
  'loadeddata',
  'canplay',
  'playing',
  'video-error',
])
const WALLPAPER_TIMING_WINDOW_MS = 10000
const WALLPAPER_TIMING_MAX_PER_WINDOW = 64
let wallpaperTimingWindowStart = 0
let wallpaperTimingCount = 0
const reportWallpaperTiming = entry => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const stage = typeof entry.stage === 'string' ? entry.stage.trim() : ''
  if (!WALLPAPER_TIMING_STAGES.has(stage)) return false
  const now = Date.now()
  if (now - wallpaperTimingWindowStart >= WALLPAPER_TIMING_WINDOW_MS || now < wallpaperTimingWindowStart) {
    wallpaperTimingWindowStart = now
    wallpaperTimingCount = 0
  }
  if (wallpaperTimingCount >= WALLPAPER_TIMING_MAX_PER_WINDOW) return false
  wallpaperTimingCount += 1
  const payload = { level: 'info', event: 'wallpaper-timing', stage }
  for (const key of ['navId', 'elapsedMs', 'rendererElapsedMs', 'pageMs', 'readyState']) {
    if (typeof entry[key] === 'number' && Number.isFinite(entry[key])) payload[key] = entry[key]
  }
  for (const key of ['hintUsed', 'cacheLikely', 'partnerMain', 'pooledHit']) {
    if (typeof entry[key] === 'boolean') payload[key] = entry[key]
  }
  for (const key of ['hostKind', 'mode', 'errorKind']) {
    if (typeof entry[key] === 'string') payload[key] = entry[key].slice(0, 32)
  }
  void request('view-diag', payload).catch(() => {})
  return true
}
const listen = (channel, callback) => {
  const handler = (_event, value) => callback(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}
contextBridge.exposeInMainWorld('kodeHost', { version: 1, request })
contextBridge.exposeInMainWorld('kodeDesktop', {
  island: process.platform === 'darwin',
  pickDirectory: () => ipcRenderer.invoke('kode-desktop:pick-directory'),
  ...(process.platform === 'darwin' ? {
    dictate: () => ipcRenderer.invoke('kode-desktop:dictate'),
    openNotificationSettings: () => ipcRenderer.invoke('kode-desktop:notification-settings'),
  } : {}),
  notify: data => ipcRenderer.invoke('kode-desktop:notification', data),
  onNotificationClick: cb => listen('kode-desktop:notification-click', cb),
  resizeIsland: size => ipcRenderer.send('kode-desktop:island-size', size),
  onIslandDismiss: cb => listen('kode-desktop:island-dismiss', cb),
  browser: {
    request: (action, data = {}) => ipcRenderer.invoke('kode-browser:request', action, data),
    onState: cb => listen('kode-browser:state', cb),
  },
  revealPath: file => ipcRenderer.invoke('kode-desktop:workspace-file', 'reveal', file),
  openPath: file => ipcRenderer.invoke('kode-desktop:workspace-file', 'open', file),
  saveFileAs: file => ipcRenderer.invoke('kode-desktop:workspace-file', 'save', file),
  filePath: file => webUtils.getPathForFile(file),
  reportWallpaperTiming,
})

let pendingPowerState
let hasPendingPowerState = false
const applyPowerState = payload => {
  const root = document.documentElement
  if (!root) return false
  const onBattery = typeof payload === 'object' && payload !== null
    ? Boolean(payload.onBattery)
    : Boolean(payload)
  const thermalState = typeof payload === 'object' && payload !== null && typeof payload.thermalState === 'string'
    ? payload.thermalState
    : 'unknown'
  const lowPowerMode = typeof payload === 'object' && payload !== null
    ? Boolean(payload.lowPowerMode)
    : false
  root.setAttribute?.('data-kode-power-source', onBattery ? 'battery' : 'ac')
  if (['nominal', 'fair', 'serious', 'critical'].includes(thermalState)) {
    root.setAttribute?.('data-kode-thermal-state', thermalState)
  } else {
    root.removeAttribute?.('data-kode-thermal-state')
  }
  root.toggleAttribute?.('data-kode-low-power-mode', lowPowerMode)
  // Do not flag <html data-kode-battery> on normal battery unplug (e.g. 90-100%).
  root.removeAttribute?.('data-kode-battery')
  return true
}

// Mark the document before DSH's own startup script checks embedding mode.
const initialFullscreen = process.argv.includes('--kode-window-chrome-fullscreen=1')
let windowChrome = {
  fullscreen: initialFullscreen,
  trafficLights: process.platform === 'darwin' && !initialFullscreen,
}
const applyWindowChrome = () => {
  const root = document.documentElement
  if (!root) return
  root.toggleAttribute?.('data-fullscreen', windowChrome.fullscreen)
  root.toggleAttribute?.('data-kode-fullscreen', windowChrome.fullscreen)
  root.setAttribute('data-kode-traffic-lights', windowChrome.trafficLights ? 'true' : 'false')
  root.style?.setProperty('--kode-traffic-lights-inset', windowChrome.trafficLights ? '86px' : '0px')
}
const mark = () => {
  if (!document.documentElement) return false
  document.documentElement.setAttribute('data-kode-embed', '1')
  const prefix = '--kode-embed-attributes='
  const encoded = process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length)
  if (encoded) try {
    for (const [name, value] of Object.entries(JSON.parse(decodeURIComponent(encoded))))
      if (name.startsWith('data-') && typeof value === 'string') document.documentElement.setAttribute(name, value)
  } catch {}
  const macos = process.platform === 'darwin'
  document.documentElement.setAttribute('data-kode-platform', macos ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux')
  if (document.documentElement.hasAttribute('data-windows-titlebar'))
    document.documentElement.style?.setProperty('--dsh-windows-titlebar-height', '32px')
  applyWindowChrome()
  if (hasPendingPowerState) {
    applyPowerState(pendingPowerState)
    hasPendingPowerState = false
  }
  return true
}
if (!mark()) {
  const observer = new MutationObserver(() => { if (mark()) observer.disconnect() })
  observer.observe(document, { childList: true })
}

ipcRenderer.on('kode:window-chrome', (_event, payload) => {
  if (
    !payload
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || typeof payload.fullscreen !== 'boolean'
    || typeof payload.trafficLights !== 'boolean'
  ) return
  const fullscreen = payload.fullscreen
  const trafficLights = process.platform === 'darwin' && !fullscreen && Boolean(payload.trafficLights)
  windowChrome = { fullscreen, trafficLights }
  applyWindowChrome()
  window.dispatchEvent(new Event('kode-window-chrome'))
})

ipcRenderer.on('kode:power', (_event, power) => {
  pendingPowerState = power
  hasPendingPowerState = !applyPowerState(power)
  window.dispatchEvent(new Event('kode-power'))
})

ipcRenderer.on('kode:system-resume', () => window.dispatchEvent(new Event('kode-system-resume')))
