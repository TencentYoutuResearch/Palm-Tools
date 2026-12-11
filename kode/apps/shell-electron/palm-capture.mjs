import { BrowserWindow, session } from 'electron'

// The Rust engine has already validated and fetched the page. The shell's
// exclusive responsibility is the visible, isolated camera window.
export async function capturePalm(parent, engine, args) {
  const prepared = await engine.invoke('prepare_palm_capture', args)
  let child
  try {
    const relay = new URL(prepared.url)
    const sdk = new URL(prepared.sdkOrigin)
    if (relay.protocol !== 'http:' || relay.hostname !== '127.0.0.1' || !relay.port || sdk.protocol !== 'https:')
      throw new Error('Invalid Palm capture origin')
    const allowed = new Set([relay.origin, sdk.origin])
    const partition = 'kode-palm-' + prepared.id
    const permissions = session.fromPartition(partition)
    child = new BrowserWindow({
      parent, title: 'Kode · Palm', width: 480, height: 720, resizable: false,
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    const wc = child.webContents
    const trusted = (contents, url) => {
      try { return contents === wc && allowed.has(new URL(url).origin) } catch { return false }
    }
    permissions.setPermissionCheckHandler((contents, permission, origin, details) =>
      permission === 'media' && details.mediaType !== 'audio' && trusted(contents, origin))
    permissions.setPermissionRequestHandler((contents, permission, callback, details) =>
      callback(permission === 'media' && details.mediaTypes?.includes('video') && !details.mediaTypes?.includes('audio') && trusted(contents, details.requestingUrl)))
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ code: 10008, message: 'palm capture did not finish in time' }), 180000)
      const finish = value => { clearTimeout(timer); resolve(value) }
      const navigation = event => {
        let url
        try { url = new URL(event.url) } catch { event.preventDefault(); return }
        if (url.protocol === 'kodepalm:') {
          event.preventDefault()
          // Only the expected capture page may return its actual SDK result.
          if (!trusted(wc, event.initiator?.url ?? event.frame?.url ?? wc.getURL())) return
          try { const value = JSON.parse(decodeURIComponent(url.hash.slice(1))); if (value && typeof value === 'object' && !Array.isArray(value)) finish(value) } catch {}
          return
        }
        if (!allowed.has(url.origin) && !['about:', 'blob:', 'data:'].includes(url.protocol)) event.preventDefault()
      }
      wc.on('will-frame-navigate', navigation)
      wc.on('will-redirect', navigation)
      child.once('closed', () => finish({ code: 10002, message: 'closed' }))
      void wc.loadURL(relay.href).catch(error => { clearTimeout(timer); reject(error) })
    })
  } finally {
    if (child && !child.isDestroyed()) child.close()
    await engine.invoke('finish_palm_capture', { id: prepared.id }).catch(() => {})
  }
}
