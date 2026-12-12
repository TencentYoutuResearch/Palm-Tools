import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const tauriSrc = new URL('../src-tauri/src/', import.meta.url)
const readRust = (rel: string) => readFileSync(new URL(rel, tauriSrc), 'utf8')
const embedTemplate = readFileSync(new URL('../../../deploy/embed.js', import.meta.url), 'utf8')

function mountEmbed(platform: 'macos' | 'windows' | 'linux', hasTokenForm = false) {
  const frames: string[] = []
  const assigned: string[] = []
  const windowListeners = new Map<string, Array<(event: any) => void>>()

  const root = {
    style: {
      colorScheme: '',
      setProperty() {},
    },
    setAttribute() {},
    appendChild(node: any) {
      if (node.tagName === 'IFRAME' && typeof node.src === 'string') {
        frames.push(node.src)
      }
    },
  }

  const documentObj = {
    documentElement: root,
    createElement(tag: string) {
      return {
        tagName: tag.toUpperCase(),
        hidden: false,
        src: '',
        style: {},
        remove() {},
        attachShadow: () => ({ innerHTML: '', querySelector: () => ({ append() {} }) }),
      }
    },
    querySelector(selector: string) {
      if (hasTokenForm && selector === 'form#token-form input[name="token"]') {
        return { form: { before() {} } }
      }
      return null
    },
    addEventListener() {},
  }

  const windowObj: Record<string, any> = {
    document: documentObj,
    location: {
      assign(url: string) {
        assigned.push(url)
      },
    },
    addEventListener(type: string, listener: (event: any) => void) {
      const list = windowListeners.get(type) ?? []
      list.push(listener)
      windowListeners.set(type, list)
    },
    dispatchEvent() {
      return true
    },
  }
  windowObj.top = windowObj
  windowObj.window = windowObj

  const config = JSON.stringify({
    platform,
    localDsh: true,
    attributes: {},
    drag: null,
  })
  const script = embedTemplate.replace('__KODE_EMBED_CONFIG__', config)
  vm.runInNewContext(script, {
    window: windowObj,
    document: documentObj,
    CustomEvent: class {
      type: string
      detail: unknown
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type
        this.detail = init?.detail
      }
    },
    Element: class {},
    sessionStorage: { getItem: () => '0', setItem() {} },
    setTimeout: () => 0,
  })

  function dispatchKeydown(init: Partial<{
    key: string
    code: string
    metaKey: boolean
    ctrlKey: boolean
    altKey: boolean
    shiftKey: boolean
  }>) {
    let prevented = false
    let stopped = false
    const event = {
      key: init.key ?? '',
      code: init.code ?? '',
      metaKey: init.metaKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      altKey: init.altKey ?? false,
      shiftKey: init.shiftKey ?? false,
      preventDefault() { prevented = true },
      stopImmediatePropagation() { stopped = true },
    }
    for (const listener of windowListeners.get('keydown') ?? []) {
      listener(event)
      if (stopped) break
    }
    return { prevented, stopped }
  }

  return { frames, assigned, dispatchKeydown }
}

test('main window lookup uses get_window so child webviews like dsh do not hide it from Tauri', () => {
  for (const file of ['lib.rs', 'commands.rs', 'extensions/view.rs']) {
    const code = readRust(file).replace(/\/\/.*$/gm, '')
    assert.ok(
      !code.includes('get_webview_window("main")'),
      `${file} must use get_window("main") because child webviews flip is_webview_window() to false`,
    )
  }
  const viewRs = readRust('extensions/view.rs')
  assert.ok(viewRs.includes('action == "hide-window"'))
  assert.ok(viewRs.includes('hide_main_window_handle'))
})

test('macOS extension view bridge forwards Cmd+W to hide-window without swallowing Ctrl+W or modifiers', () => {
  const normal = mountEmbed('macos', false)
  const cmdW = normal.dispatchKeydown({ key: 'w', code: 'KeyW', metaKey: true })
  assert.equal(cmdW.prevented, true)
  assert.equal(cmdW.stopped, true)
  assert.equal(normal.frames.length, 1)
  assert.ok(normal.frames[0].startsWith('kode-host://hide-window?'))

  const ctrlW = normal.dispatchKeydown({ key: 'w', code: 'KeyW', ctrlKey: true })
  assert.equal(ctrlW.prevented, false)
  assert.equal(normal.frames.length, 1)

  const cmdShiftW = normal.dispatchKeydown({ key: 'W', code: 'KeyW', metaKey: true, shiftKey: true })
  assert.equal(cmdShiftW.prevented, false)
  assert.equal(normal.frames.length, 1)

  const login = mountEmbed('macos', true)
  const loginCmdW = login.dispatchKeydown({ key: 'w', code: 'KeyW', metaKey: true })
  assert.equal(loginCmdW.prevented, true)
  assert.deepEqual(login.assigned, ['kode-host://hide-window'])
})

test('non-macOS extension view bridge does not hide the main window on Cmd+W or Ctrl+W', () => {
  const win = mountEmbed('windows', false)
  const res = win.dispatchKeydown({ key: 'w', code: 'KeyW', ctrlKey: true })
  assert.equal(res.prevented, false)
  assert.equal(win.frames.length, 0)
})
