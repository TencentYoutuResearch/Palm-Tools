const { contextBridge, ipcRenderer, webUtils } = require('electron')
function subscribe(channel, callback, match) {
  const handler = (_event, name, value) => { if (name === match) callback(value) }
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}
contextBridge.exposeInMainWorld('kodeShell', {
  invoke: (command, args = {}) => ipcRenderer.invoke('kode:invoke', command, args),
  onEvent: (name, callback) => subscribe('kode:event', callback, name),
  onChannel: (id, callback) => subscribe('kode:channel', callback, id),
  filePath: file => webUtils.getPathForFile(file),
})

ipcRenderer.on('kode:coverage', (_event, covered) => {
  document.documentElement.toggleAttribute('data-kode-covered', covered)
  window.dispatchEvent(new Event('kode-coverage'))
})
