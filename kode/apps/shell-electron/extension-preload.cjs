const { contextBridge, ipcRenderer, webUtils } = require('electron')
if (process.argv.includes('--kode-dsh-resource-timing')) performance.setResourceTimingBufferSize(1500)

const request = (action, params = {}) => ipcRenderer.invoke('kode:view-request', action, params)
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
})

// Mark the document before DSH's own startup script checks embedding mode.
const mark = () => {
  if (!document.documentElement) return false
  document.documentElement.setAttribute('data-kode-embed', '1')
  const prefix = '--kode-embed-attributes='
  const encoded = process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length)
  if (encoded) try {
    for (const [name, value] of Object.entries(JSON.parse(decodeURIComponent(encoded))))
      if (name.startsWith('data-') && typeof value === 'string') document.documentElement.setAttribute(name, value)
  } catch {}
  document.documentElement.setAttribute('data-kode-platform', process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux')
  if (document.documentElement.hasAttribute('data-windows-titlebar'))
    document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '32px')
  return true
}
if (!mark()) {
  const observer = new MutationObserver(() => { if (mark()) observer.disconnect() })
  observer.observe(document, { childList: true })
}

ipcRenderer.on('kode:power', (_event, battery) => {
  document.documentElement.toggleAttribute('data-kode-battery', battery)
  window.dispatchEvent(new Event('kode-power'))
})

ipcRenderer.on('kode:system-resume', () => window.dispatchEvent(new Event('kode-system-resume')))
