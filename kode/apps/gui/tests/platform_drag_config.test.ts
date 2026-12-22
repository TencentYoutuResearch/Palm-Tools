import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = new URL('../src-tauri/', import.meta.url)
const read = (name: string) => JSON.parse(readFileSync(new URL(name, root), 'utf8'))
const appSource = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8')

test('macOS disables only the native drag handler and keeps the base window shape', () => {
  const base = read('tauri.conf.json')
  const macos = read('tauri.macos.conf.json')
  const baseWindow = base.app.windows[0]
  const macWindow = macos.app.windows[0]

  assert.equal(baseWindow.dragDropEnabled, true)
  assert.equal(macWindow.dragDropEnabled, false)
  assert.deepEqual(
    { ...macWindow, dragDropEnabled: true },
    baseWindow,
  )
})

test('Windows Electron uses native caption buttons instead of adding a titlebar over the view', () => {
  assert.match(appSource, /const isElectronHost = hostKind\(\) === 'electron'/)
  assert.match(appSource, /const customWindowsCaption = isWindows && !isElectronHost/)
  assert.equal(appSource.match(/\{#if customWindowsCaption\}<WindowsWindowControls \/>\{\/if\}/g)?.length, 4,
    'custom controls are limited to the legacy Tauri shell')
  assert.match(appSource, /\{#if customWindowsCaption && extImmersive\}\s*\{@render windowsCaption\(\)\}/)
  assert.equal(appSource.match(/\{#if isWindows\}\{@render windowsCaption\(isElectronHost\)\}/g)?.length, 3,
    'full-window covers keep an invisible native drag surface')
  assert.match(appSource, /#snippet windowsCaption\(native = false\)/)
  assert.match(appSource, /class:windows-caption-native=\{native\}/)
  assert.match(appSource, /\.windows-caption-native\s*\{[^}]*background:\s*transparent;/)
  assert.match(appSource, /\.root\.windows\.ext-immersive\.custom-caption \.term-wrapper\s*\{\s*top:\s*var\(--windows-caption-h\);/,
    'only the Tauri fallback offsets the view below its strip')
  assert.match(appSource, /if \(!isWindows \|\| !isElectronHost \|\| extImmersive\) return/)
  assert.match(appSource, /invoke\('window\.setTitleBarOverlay', \{ \.\.\.palette, height: 32 \}\)/)
})
