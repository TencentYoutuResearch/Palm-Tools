// Run with Electron, not node --test. No system notifications are posted.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, protocol } from 'electron'
import { keyedAvatar, rasterizeBotIcon } from '../bot-notifications.mjs'
import { Desktop } from '../native-desktop.mjs'

protocol.registerSchemesAsPrivileged([{ scheme: 'kode-app', privileges: { standard: true, secure: true } }])
app.whenReady().then(async () => {
  protocol.handle('kode-app', async ({ url }) => {
    if (url === 'kode-app://gui/backend-icons/codex.png') {
      const png = await readFile(new URL('../../gui/public/backend-icons/codex.png', import.meta.url))
      return new Response(png, { headers: { 'Content-Type': 'image/png' } })
    }
    return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } })
  })
  const window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } })
  await window.loadURL('kode-app://gui/')
  const path = fileURLToPath(new URL('../../../deploy/resources/avatars/gallery/GPT娘/idle/frame-01.webp', import.meta.url))
  const webp = await readFile(path)
  const render = async (frame, source = 'gallery/GPT娘') => {
    const avatar = await keyedAvatar({ avatar: source, bot_agent_type: 'codex' },
      () => frame, (source, fallback) => rasterizeBotIcon(window.webContents, source, fallback))
    assert.match(avatar, /^data:image\/png;base64,/)
    const icon = Desktop.prototype.botIcon(avatar)
    assert.deepEqual(icon.getSize(), { width: 128, height: 128 })
    return icon.toPNG()
  }
  const portrait = await render('data:image/webp;base64,' + webp.toString('base64'))
  assert.deepEqual(await render(null, path), portrait)
  const agent = await render(null)
  assert.notDeepEqual(portrait, agent)
  assert.deepEqual(await render('data:image/webp;base64,AAAA'), agent)
  console.log(`PNG output: gallery ${portrait.length} bytes, fallback ${agent.length} bytes`)
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
