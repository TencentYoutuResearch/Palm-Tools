import { desktopUpdateProgress, desktopUpdateState } from '../../../../integrations/dsh/src/desktop-update-contract.mjs'
/** The renderer's only desktop dependency. Native methods and engine RPC share
 * the same contract, but only the shell adapter talks to the native host. */
import { tauriBridge } from './host_tauri.ts'

export type UnlistenFn = () => void
export type HostEvent<T> = { payload: T }
type Listener<T> = (event: HostEvent<T>) => void
export type DropEvent = { type: string; paths?: string[]; position?: { x: number; y: number } }
export class PhysicalPosition {
  x: number; y: number
  constructor(x: number, y: number) { this.x = x; this.y = y }
}
export class PhysicalSize {
  width: number; height: number
  constructor(width: number, height: number) { this.width = width; this.height = height }
}
export interface Monitor {
  name: string | null; position: PhysicalPosition; size: PhysicalSize
  workArea: { position: PhysicalPosition; size: PhysicalSize }; scaleFactor: number
}
export interface DialogOptions {
  title?: string; defaultPath?: string; multiple?: boolean; directory?: boolean
  filters?: { name: string; extensions: string[] }[]
}
export type ShortcutEvent = { state?: string }
export interface HostWindow {
  label: string
  outerPosition(): Promise<PhysicalPosition>
  outerSize(): Promise<PhysicalSize>
  scaleFactor(): Promise<number>
  setPosition(value: PhysicalPosition): Promise<void>
  setSize(value: PhysicalSize): Promise<void>
  setTitle(title: string): Promise<void>
  isMaximized(): Promise<boolean>
  isFullscreen(): Promise<boolean>
  setFullscreen(value: boolean): Promise<void>
  maximize(): Promise<void>; unmaximize(): Promise<void>; toggleMaximize(): Promise<void>
  minimize(): Promise<void>; close(): Promise<void>; startDragging(): Promise<void>
  onResized(cb: Listener<PhysicalSize>): Promise<UnlistenFn>
  onFocusChanged(cb: Listener<boolean>): Promise<UnlistenFn>
  onDragDropEvent(cb: Listener<DropEvent>): Promise<UnlistenFn>
  listen<T>(event: string, cb: Listener<T>): Promise<UnlistenFn>
}
export interface ChannelBinding<T> {
  wire: unknown
  onMessage(cb: (value: T) => void): void
  dispose(): void
}
export interface UpdateHandle extends Omit<NonNullable<ReturnType<typeof desktopUpdateState>['update']>, 'manual'> {
  manual?: boolean
  body?: string | null
  close(): Promise<void>
  downloadAndInstall(callback: (event:
    | { event: 'Started'; data: { contentLength?: number } }
    | { event: 'Progress'; data: { chunkLength: number } }
    | { event: 'Finished' }) => void, options?: { timeout?: number }): Promise<void>
}
export interface HostBridge {
  kind: 'tauri' | 'electron'
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>
  listen<T>(event: string, callback: Listener<T>): Promise<UnlistenFn>
  channel<T>(): ChannelBinding<T>
  window(): HostWindow
  webviewDrop(cb: Listener<DropEvent>): Promise<UnlistenFn>
  open(options: DialogOptions): Promise<string | string[] | null>
  save(options: DialogOptions): Promise<string | null>
  cursorPosition(): Promise<PhysicalPosition>
  currentMonitor(): Promise<Monitor | null>
  monitorFromPoint(x: number, y: number): Promise<Monitor | null>
  register(accelerator: string, callback: (event: ShortcutEvent) => void): Promise<void>
  unregister(accelerator: string): Promise<void>
  getVersion(): Promise<string>
  relaunch(): Promise<void>
  createUpdate(metadata: unknown): UpdateHandle
  filePath(file: File): string
}

/** Electron preload's narrow, context-isolated interface; no raw IPC exposed. */
interface ElectronHost {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>
  onEvent(event: string, cb: (payload: unknown) => void): UnlistenFn
  onChannel(id: number, cb: (payload: unknown) => void): UnlistenFn
  filePath(file: File): string
}
declare global { interface Window { kodeShell?: ElectronHost } }

let nextChannel = 0
function electronBridge(native: ElectronHost): HostBridge {
  const invoke = <T>(command: string, args?: Record<string, unknown>) => native.invoke(command, args) as Promise<T>
  const listen = <T>(event: string, cb: Listener<T>) => Promise.resolve(native.onEvent(event, payload => cb({ payload: payload as T })))
  const win = (): HostWindow => ({
    label: 'main',
    outerPosition: () => invoke('window.position'),
    outerSize: () => invoke('window.size'),
    scaleFactor: () => invoke('window.scale'),
    setPosition: position => invoke('window.setPosition', { position }),
    setSize: size => invoke('window.setSize', { size }),
    setTitle: title => invoke('window.setTitle', { title }),
    isMaximized: () => invoke('window.isMaximized'),
    isFullscreen: () => invoke('window.isFullscreen'),
    setFullscreen: value => invoke('window.setFullscreen', { value }),
    maximize: () => invoke('window.maximize'),
    unmaximize: () => invoke('window.unmaximize'),
    toggleMaximize: () => invoke('window.toggleMaximize'),
    minimize: () => invoke('window.minimize'),
    close: () => invoke('window.close'),
    startDragging: () => Promise.resolve(), // Chromium handles native drag regions.
    onResized: cb => listen('window-resized', cb),
    onFocusChanged: cb => listen('window-focused', cb),
    // HTML5 drops are handled by webUtils.getPathForFile in the preload.
    onDragDropEvent: async () => () => {},
    listen,
  })
  const shortcuts = new Map<string, UnlistenFn>()
  return {
    kind: 'electron', invoke, listen, window: win,
    channel<T>(): ChannelBinding<T> {
      const id = ++nextChannel
      let stop: UnlistenFn | undefined
      return {
        wire: id,
        onMessage: cb => { stop?.(); stop = native.onChannel(id, data => cb(data as T)) },
        dispose: () => { stop?.(); stop = undefined },
      }
    },
    webviewDrop: async () => () => {},
    open: options => invoke('dialog.open', { options }),
    save: options => invoke('dialog.save', { options }),
    cursorPosition: () => invoke('screen.cursor'),
    currentMonitor: () => invoke('screen.current'),
    monitorFromPoint: (x, y) => invoke('screen.point', { x, y }),
    async register(accelerator, cb) {
      await invoke('shortcut.register', { accelerator })
      shortcuts.get(accelerator)?.()
      shortcuts.set(accelerator, native.onEvent('shortcut:' + accelerator, () => cb({ state: 'Pressed' })))
    },
    async unregister(accelerator) {
      shortcuts.get(accelerator)?.(); shortcuts.delete(accelerator)
      await invoke('shortcut.unregister', { accelerator })
    },
    getVersion: () => invoke('app.getVersion'),
    relaunch: () => invoke('app.relaunch'),
    createUpdate(metadata) {
      const { id, body } = metadata as { id: string; body?: string }
      const update = desktopUpdateState({ update: metadata }).update
      if (!update) throw new Error('Missing desktop update version')
      const { manual } = update
      return {
        ...update, body,
        close: () => invoke('updates.close', { id }),
        async downloadAndInstall(callback) {
          if (!manual) callback({ event: 'Started', data: {} })
          let downloaded = 0
          const stop = native.onEvent('updates.progress', (payload) => {
            if ((payload as { id?: string } | null)?.id !== id) return
            const progress = desktopUpdateProgress(payload)
            if (progress.downloaded < downloaded) return
            callback({ event: 'Started', data: { contentLength: progress.contentLength ?? undefined } })
            callback({ event: 'Progress', data: { chunkLength: progress.downloaded - downloaded } })
            downloaded = progress.downloaded
          })
          try { await invoke('updates.download', { id }) }
          finally { stop() }
          if (!manual) callback({ event: 'Finished' })
        },
      }
    },
    filePath: file => native.filePath(file),
  }
}

export function hostBridge(): HostBridge {
  const native = typeof window !== 'undefined' ? window.kodeShell : undefined
  if (!native) return tauriBridge
  return electron ??= electronBridge(native)
}
export const hostKind = () => hostBridge().kind
let electron: HostBridge | undefined

export class Channel<T> {
  readonly binding: ChannelBinding<T>
  constructor() { this.binding = hostBridge().channel<T>() }
  set onmessage(cb: (value: T) => void) { this.binding.onMessage(cb) }
  dispose() { this.binding.dispose() }
}
export function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const wire = args && Object.fromEntries(Object.entries(args).map(([key, value]) =>
    [key, value instanceof Channel ? value.binding.wire : value]))
  return hostBridge().invoke<T>(command, wire)
}
export const listen = <T>(event: string, cb: Listener<T>) => hostBridge().listen(event, cb)
export const getCurrentWindow = () => hostBridge().window()
export const getCurrentWebviewWindow = getCurrentWindow
export const getCurrentWebview = () => ({ onDragDropEvent: (cb: Listener<DropEvent>) => hostBridge().webviewDrop(cb) })
export const open = (options: DialogOptions) => hostBridge().open(options)
export const save = (options: DialogOptions) => hostBridge().save(options)
export const cursorPosition = () => hostBridge().cursorPosition()
export const currentMonitor = () => hostBridge().currentMonitor()
export const monitorFromPoint = (x: number, y: number) => hostBridge().monitorFromPoint(x, y)
export const register = (accelerator: string, cb: (event: ShortcutEvent) => void) => hostBridge().register(accelerator, cb)
export const unregister = (accelerator: string) => hostBridge().unregister(accelerator)
export const getVersion = () => hostBridge().getVersion()
export const relaunch = () => hostBridge().relaunch()
export const createUpdate = (metadata: unknown) => hostBridge().createUpdate(metadata)
