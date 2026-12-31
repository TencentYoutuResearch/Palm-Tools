import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction, runInNewContext } from 'node:vm'
import { windowsTitleBarOverlayForColor, windowsTitleBarOverlayForTheme } from '../titlebar-overlay.mjs'

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const viewsSource = read('views.mjs')
const configBody = viewsSource.slice(
  viewsSource.indexOf('export function viewEmbedConfig('),
  viewsSource.indexOf('const sameBounds'),
).replace(/^export\s+/, '')
const { viewEmbedConfig } = compileFunction(`${configBody}\nreturn { viewEmbedConfig }`, [])()

test('Windows DSH views reserve a 32px caption row only in the Electron shell', () => {
  const contribution = {
    drag_region: { selector: 'x' },
    html_attributes: {
      '*': { 'data-global': '1' },
      windows: { 'data-platform-attr': '2' },
      macos: { 'data-platform-attr': '3' },
    },
  }
  const windows = viewEmbedConfig('kode.new-ui', 'dsh', contribution, 'windows')
  assert.equal(windows.localDsh, true)
  assert.deepEqual(windows.attributes, {
    'data-global': '1',
    'data-platform-attr': '2',
    'data-windows-titlebar': '',
  })

  const macos = viewEmbedConfig('kode.new-ui', 'dsh', contribution, 'macos')
  assert.equal(macos.attributes['data-windows-titlebar'], undefined)
  assert.equal(macos.attributes['data-platform-attr'], '3')
  assert.equal(viewEmbedConfig('other.extension', 'panel', contribution, 'windows').attributes['data-windows-titlebar'], undefined)
  assert.match(viewsSource, /'--kode-embed-attributes=' \+ encodeURIComponent\(JSON\.stringify\(config\.attributes\)\)/)
  assert.match(viewsSource, /request\('caption-color', \{ color \}\)/)
})

function runPreload(attributes, platform = 'win32', extraArgv = []) {
  const attrs = new Map()
  const styles = new Map()
  const listeners = new Map()
  const events = []
  const context = {
    require: name => name === 'electron'
      ? {
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: {
          on: (channel, handler) => listeners.set(channel, handler),
          invoke: async () => null,
        },
        webUtils: { getPathForFile() {} },
      }
      : {},
    process: {
      argv: ['electron', '--kode-embed-attributes=' + encodeURIComponent(JSON.stringify(attributes)), ...extraArgv],
      platform,
    },
    performance: { setResourceTimingBufferSize() {} },
    document: {
      documentElement: {
        setAttribute: (name, value) => attrs.set(name, value),
        hasAttribute: name => attrs.has(name),
        toggleAttribute: (name, force) => {
          const on = force === undefined ? !attrs.has(name) : Boolean(force)
          if (on) attrs.set(name, '')
          else attrs.delete(name)
          return on
        },
        style: { setProperty: (name, value) => styles.set(name, value) },
      },
    },
    MutationObserver: class { observe() {} disconnect() {} },
    window: { dispatchEvent: event => events.push(event.type) },
    Event: class { constructor(type) { this.type = type } },
  }
  runInNewContext(read('extension-preload.cjs'), context)
  return {
    attrs,
    styles,
    events,
    emit: (channel, payload) => listeners.get(channel)?.({}, payload),
  }
}

test('sandboxed extension preload applies html attributes without Buffer and sizes the DSH caption', () => {
  const windows = runPreload({ 'data-windows-titlebar': '' })
  assert.equal(windows.attrs.get('data-kode-embed'), '1')
  assert.equal(windows.attrs.get('data-kode-platform'), 'windows')
  assert.equal(windows.attrs.get('data-windows-titlebar'), '')
  assert.equal(windows.attrs.get('data-kode-traffic-lights'), 'false')
  assert.equal(windows.styles.get('--kode-traffic-lights-inset'), '0px')
  assert.equal(windows.styles.get('--dsh-windows-titlebar-height'), '32px')

  const macos = runPreload({}, 'darwin')
  assert.equal(macos.attrs.get('data-kode-platform'), 'macos')
  assert.equal(macos.attrs.get('data-kode-traffic-lights'), 'true')
  assert.equal(macos.styles.get('--kode-traffic-lights-inset'), '78px')
  assert.equal(macos.styles.has('--dsh-windows-titlebar-height'), false)

  macos.emit('kode:window-chrome', { fullscreen: true, trafficLights: false })
  assert.equal(macos.attrs.get('data-fullscreen'), '')
  assert.equal(macos.attrs.get('data-kode-fullscreen'), '')
  assert.equal(macos.attrs.get('data-kode-traffic-lights'), 'false')
  assert.equal(macos.styles.get('--kode-traffic-lights-inset'), '0px')
  assert.deepEqual(macos.events, ['kode-window-chrome'])

  // Initial fullscreen argv prevents first-frame 78px->0px flicker; non-macOS clamps mis-sent trafficLights=true.
  const macosFullscreen = runPreload({}, 'darwin', ['--kode-window-chrome-fullscreen=1'])
  assert.equal(macosFullscreen.attrs.get('data-fullscreen'), '')
  assert.equal(macosFullscreen.attrs.get('data-kode-fullscreen'), '')
  assert.equal(macosFullscreen.attrs.get('data-kode-traffic-lights'), 'false')
  assert.equal(macosFullscreen.styles.get('--kode-traffic-lights-inset'), '0px')

  windows.emit('kode:window-chrome', { fullscreen: false, trafficLights: true })
  assert.equal(windows.attrs.get('data-kode-traffic-lights'), 'false')
  assert.equal(windows.styles.get('--kode-traffic-lights-inset'), '0px')
})

test('Windows Electron windows enable the native Window Controls Overlay', () => {
  const main = read('main.mjs')
  const native = read('native.mjs')
  assert.match(main, /nativeTheme\.shouldUseDarkColors/)
  assert.match(main, /process\.platform === 'win32' \? \{ titleBarOverlay: windowsTitleBarOverlayForTheme/)
  assert.match(main, /action === 'caption-color'/)
  assert.match(main, /windowsTitleBarOverlayForColor\(params\.color\)/)
  assert.match(native, /'window\.setTitleBarOverlay'/)
  assert.match(native, /process\.platform !== 'win32'/)
})

test('DSH caption color drives native caption buttons with a readable symbol color', () => {
  assert.deepEqual(windowsTitleBarOverlayForColor('rgb(249, 250, 251)'), {
    color: 'rgb(249, 250, 251)',
    symbolColor: '#0f1115',
    height: 32,
  })
  assert.deepEqual(windowsTitleBarOverlayForColor('rgb(27, 27, 28)'), {
    color: 'rgb(27, 27, 28)',
    symbolColor: '#F2F3F5',
    height: 32,
  })
  assert.equal(windowsTitleBarOverlayForColor('transparent'), null)
  assert.equal(windowsTitleBarOverlayForColor('rgba(0, 0, 0, 0)'), null)
  assert.deepEqual(windowsTitleBarOverlayForTheme(false), {
    color: '#FFFFFF',
    symbolColor: '#17191F',
    height: 32,
  })
})
