/** The only module allowed to depend on Tauri's JavaScript APIs. */
import { invoke, Channel } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow, cursorPosition, monitorFromPoint, currentMonitor, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { open, save } from '@tauri-apps/plugin-dialog'
import { register, unregister } from '@tauri-apps/plugin-global-shortcut'
import { getVersion } from '@tauri-apps/api/app'
import { relaunch } from '@tauri-apps/plugin-process'
import { Update } from '@tauri-apps/plugin-updater'
import type { HostBridge, ChannelBinding } from './host_bridge.ts'

export const tauriBridge: HostBridge = {
  kind: 'tauri', invoke, listen,
  channel<T>(): ChannelBinding<T> {
    const channel = new Channel<T>()
    return { wire: channel, onMessage: cb => { channel.onmessage = cb }, dispose: () => { channel.onmessage = () => {} } }
  },
  window() {
    const win = getCurrentWindow()
    return {
      label: win.label,
      outerPosition: () => win.outerPosition(),
      outerSize: () => win.outerSize(),
      scaleFactor: () => win.scaleFactor(),
      setPosition: value => win.setPosition(new PhysicalPosition(value.x, value.y)),
      setSize: value => win.setSize(new PhysicalSize(value.width, value.height)),
      setTitle: title => win.setTitle(title),
      isMaximized: () => win.isMaximized(),
      isFullscreen: () => win.isFullscreen(),
      setFullscreen: value => win.setFullscreen(value),
      maximize: () => win.maximize(),
      unmaximize: () => win.unmaximize(),
      toggleMaximize: () => win.toggleMaximize(),
      minimize: () => win.minimize(),
      close: () => win.close(),
      startDragging: () => win.startDragging(),
      onResized: cb => win.onResized(cb),
      onFocusChanged: cb => win.onFocusChanged(cb),
      onDragDropEvent: cb => win.onDragDropEvent(cb),
      listen: (event, cb) => getCurrentWebviewWindow().listen(event, cb),
    }
  },
  webviewDrop: cb => getCurrentWebview().onDragDropEvent(cb),
  open, save, cursorPosition, currentMonitor, monitorFromPoint,
  register, unregister, getVersion, relaunch,
  createUpdate: metadata => new Update(metadata as ConstructorParameters<typeof Update>[0]),
  filePath: file => (file as File & { path?: string }).path ?? '',
}
