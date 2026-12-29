import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { islandLayout } from '../island-layout.mjs'

const notched = { internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 32, width: 1512, height: 950 } }
const cutout = { left: 663, right: 848, height: 32 }

test('expanded token panel retains its physical 32px menu rail, not the entire panel height', () => {
  const collapsed = islandLayout(notched, cutout, { width: 96, height: 28, wing: 116 })
  assert.equal(collapsed.camera, true)
  assert.equal(collapsed.gap, 185)
  assert.equal(collapsed.rect.height, 32)
  assert.equal(collapsed.rect.width, 417)
  const expanded = islandLayout(notched, cutout, { width: 640, height: 820, wing: 116 })
  assert.equal(expanded.rect.height, 820)
  assert.equal(expanded.rect.width, 640)
  assert.equal(expanded.menuHeight, collapsed.menuHeight)
  assert.equal(expanded.menuHeight, 32)
  assert.ok(Math.abs(expanded.cameraCenter - 320) <= 1)
  assert.deepEqual(islandLayout(notched, cutout, { width: 96, height: 28, wing: 116 }), collapsed)
})

test('a tall menu bar alone does not reserve a camera gap on a built-in display', () => {
  for (const inset of [30, 33]) {
    const display = { ...notched, workArea: { ...notched.workArea, y: inset, height: notched.bounds.height - inset } }
    for (const width of [96, 160]) {
      const layout = islandLayout(display, undefined, { width, height: 28, wing: 116 })
      assert.equal(layout.camera, false)
      assert.equal(layout.gap, 0)
      assert.equal(layout.cameraCenter, width / 2)
      assert.deepEqual(layout.rect, { x: (display.bounds.width - width) / 2, y: 0, width, height: inset })
    }
  }
})

test('plain and offset displays constrain the panel to their screen and preserve menu geometry', () => {
  const display = { internal: false, bounds: { x: -600, y: 80, width: 600, height: 500 }, workArea: { x: -600, y: 104, width: 600, height: 476 } }
  const expanded = islandLayout(display, undefined, { width: 640, height: 820, wing: 116 })
  assert.deepEqual(expanded.rect, { x: -600, y: 80, width: 600, height: 476 })
  assert.equal(expanded.camera, false)
  assert.equal(expanded.gap, 0)
  assert.equal(expanded.menuHeight, 24)
})

test('a compact HUD can extend below the menu rail without stretching it', () => {
  const collapsed = { width: 96, height: 28, wing: 116 }
  const hud = islandLayout(notched, cutout, { ...collapsed, hudHeight: 90 })
  assert.equal(hud.rect.height, 90)
  assert.equal(hud.rect.width, 417)
  assert.equal(hud.menuHeight, 32)
  assert.equal(islandLayout(notched, cutout, collapsed).rect.height, 32)

  const compact = islandLayout(notched, cutout, { width: 164, height: 28, wing: 73 })
  assert.equal(compact.camera, true)
  assert.equal(compact.wing, 73)
  assert.equal(compact.rect.width, 331)
  assert.equal(compact.rect.height, 32)
})

test('native Desktop forwards single-click island dismiss on panel blur, owner focus, hide, and external blur', async () => {
  const preloadSource = await readFile(new URL('../extension-preload.cjs', import.meta.url), 'utf8')
  assert.match(preloadSource, /onIslandDismiss:\s*cb\s*=>\s*listen\('kode-desktop:island-dismiss',\s*cb\)/)

  const nativeSource = await readFile(new URL('../native-desktop.mjs', import.meta.url), 'utf8')
  const body = nativeSource
    .slice(nativeSource.indexOf('const MIN_ISLAND_WIDTH'))
    .replace(/\bexport\s+(?=class)/g, '')
  const makeDesktop = compileFunction(
    `${body}\nreturn Desktop`,
    ['execFileSync', 'app', 'Menu', 'nativeImage', 'Notification', 'screen', 'shell', 'loadBotAttachments', 'notificationGroup', 'createSessionNotifications', 'islandLayout'],
  )
  const screen = Object.assign(new EventEmitter(), {
    getDisplayMatching: () => notched,
  })
  const Desktop = makeDesktop(
    () => '[]',
    { isPackaged: false },
    {},
    {},
    class {},
    screen,
    {},
    () => null,
    () => {},
    () => ({ notify() {}, closeOwner() {} }),
    islandLayout,
  )

  let mainFocused = true
  let childFocused = false
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => mainFocused,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    webContents: new EventEmitter(),
  })
  const desktop = new Desktop(win, null)

  const sent = []
  const ownerWebContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (channel, payload) => sent.push({ channel, payload }),
  })
  const owner = { visible: true, view: { webContents: ownerWebContents } }
  const child = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => childFocused,
    getBounds: () => ({ x: 0, y: 0, width: 120, height: 28 }),
    setBounds() {},
    setAlwaysOnTop() {},
    setVisibleOnAllWorkspaces() {},
    showInactive() {},
    hide() {},
    close() { this.emit('closed') },
    destroy() { this.emit('closed') },
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      isLoadingMainFrame: () => false,
      executeJavaScript: async () => {},
    }),
  })

  desktop.childCreated(owner, child, { frameName: 'kode-token-island' })
  assert.equal(desktop.islands.get(owner).wing, 116, 'initial wing starts at DEFAULT_WING_WIDTH before metrics arrive')
  desktop.resizeIsland(owner, { width: 164, height: 28, wing: 73 })
  assert.equal(desktop.islands.get(owner).wing, 73, 'compact measured wing below 116px is preserved')
  desktop.resizeIsland(owner, { width: 96, height: 28, wing: 24 })
  assert.equal(desktop.islands.get(owner).wing, 48, 'wing clamps to the 48px safety floor')

  child.emit('blur')
  assert.deepEqual(sent.at(-1), { channel: 'kode-desktop:island-dismiss', payload: { reason: 'blur' } })

  win.emit('focus')
  assert.deepEqual(sent.at(-1), { channel: 'kode-desktop:island-dismiss', payload: { reason: 'owner-focus' } })

  ownerWebContents.emit('focus')
  assert.deepEqual(sent.at(-1), { channel: 'kode-desktop:island-dismiss', payload: { reason: 'owner-focus' } })

  win.emit('hide')
  assert.deepEqual(sent.at(-1), { channel: 'kode-desktop:island-dismiss', payload: { reason: 'owner-hide' } })

  // Switching focus from main window into child island must NOT dismiss
  const beforeSwitch = sent.length
  mainFocused = false
  childFocused = true
  win.emit('blur')
  await new Promise(r => setTimeout(r, 10))
  assert.equal(sent.length, beforeSwitch, 'focus moving from owner window to island child does not dismiss')

  // Switching focus from main window to an external macOS app DOES dismiss
  childFocused = false
  win.emit('blur')
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(sent.at(-1), { channel: 'kode-desktop:island-dismiss', payload: { reason: 'blur' } })

  const beforeNavigation = sent.length
  child.webContents.emit('did-start-navigation', { url: 'about:blank', isMainFrame: true })
  child.webContents.emit('did-start-navigation', {}, 'https://example.org/', false, false)
  assert.equal(sent.length, beforeNavigation)
  child.webContents.emit('did-start-navigation', {}, 'https://example.org/', false, true)
  child.webContents.emit('did-navigate', {}, 'https://example.org/')
  assert.equal(desktop.islands.has(owner), false)
  assert.deepEqual(sent.slice(beforeNavigation), [
    { channel: 'kode-desktop:island-dismiss', payload: { reason: 'navigation' } },
  ])
  ownerWebContents.emit('focus')
  assert.equal(sent.length, beforeNavigation + 1, 'navigation releases owner focus listener')

  const replacement = Object.assign(new EventEmitter(), child, {
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, isLoadingMainFrame: () => false, executeJavaScript: async () => {},
    }),
  })
  desktop.childCreated(owner, replacement, { frameName: 'kode-token-island' })
  child.webContents.emit('did-navigate', {}, 'https://example.org/')
  assert.equal(desktop.islands.get(owner).child, replacement)
  replacement.webContents.emit('did-navigate', { url: 'https://example.org/' })
  assert.equal(desktop.islands.has(owner), false)
  assert.equal(sent.length, beforeNavigation + 2)
})
