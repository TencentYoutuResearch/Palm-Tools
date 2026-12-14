import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const loopback = ['127.0.0.1', 'localhost', '[::1]']
const bypass = ['<local>', ...loopback].join(',')

function proxyRule(resolved) {
  const schemes = { PROXY: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5', QUIC: 'quic' }
  return resolved.split(';').map(entry => {
    const [type, address] = entry.trim().split(/\s+/, 2)
    if (type === 'DIRECT') return 'direct://'
    if (!schemes[type] || !address || !/^[\w.:[\]%-]+$/.test(address)) throw new Error('Unsupported system proxy result')
    return schemes[type] + '://' + address
  }).join(',')
}

export async function configureExtensionProxy(session) {
  // Chromium excludes loopback in system mode, including when using automatic proxy configuration.
  await session.setProxy({ mode: 'system' })
  const resolved = await Promise.all(loopback.map(host => session.resolveProxy(`http://${host}/`)))
  if (resolved.every(route => route.trim() === 'DIRECT')) return
  // A manual system configuration can explicitly subtract loopback from its
  // bypass rules. Retain the effective proxies for external HTTP and HTTPS.
  const [http, https] = await Promise.all(['http', 'https'].map(scheme =>
    session.resolveProxy(`${scheme}://example.com/`).then(proxyRule)))
  await session.setProxy({ mode: 'fixed_servers', proxyRules: `http=${http};https=${https}`, proxyBypassRules: bypass })
  const checked = await Promise.all(loopback.map(host => session.resolveProxy(`http://${host}/`)))
  if (checked.some(route => route.trim() !== 'DIRECT')) throw new Error('Extension loopback proxy bypass could not be established')
}

export async function clearExtensionAssets(session) {
  await session.clearCache()
  await session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] })
}

export async function prepareExtensionAssets(session, stamp, { version, extension }) {
  const meta = await Promise.all(['package.json', 'vendor/kode-dsh.json'].map(path =>
    readFile(join(extension.dir, path), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })))
  const fingerprint = createHash('sha256').update(JSON.stringify([version, extension.manifest?.version, ...meta])).digest('hex')
  const previous = await readFile(stamp, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  if (previous === fingerprint) return false
  await clearExtensionAssets(session)
  const pending = stamp + '.' + process.pid + '.tmp'
  await writeFile(pending, fingerprint, { mode: 0o600 })
  await rename(pending, stamp)
  return true
}

export async function recoverExtensionStyles(record) {
  const contents = record.view.webContents
  if (record.stylesheetRecoveryAttempted || contents.isDestroyed()) return false
  record.stylesheetRecoveryAttempted = true
  await clearExtensionAssets(contents.session)
  if (contents.isDestroyed()) return false
  contents.reloadIgnoringCache()
  return true
}
