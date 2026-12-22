import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const guardSource = readFileSync(new URL('../src/agent-client/composer-height-guard.js', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const clientSource = await readAgentClientSource()

function loadGuard(extra = {}) {
  const scope = { Number, ...extra }
  vm.runInNewContext(guardSource, scope)
  return scope.composerHeightGuard
}

function text(value) {
  return { nodeType: 3, nodeValue: value }
}

function element(nodeName, children = [], attrs = []) {
  const node = {
    nodeType: 1,
    nodeName,
    lastChild: null,
    hasAttribute: name => attrs.includes(name),
  }
  let previous = null
  for (const child of children) {
    child.parentNode = node
    child.previousSibling = previous
    previous = child
    node.lastChild = child
  }
  return node
}

function runtimeCss() {
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  return css
}

test('the client installs the composer height guard and ships its offset rule', () => {
  assert.match(clientSource, /var composerHeightGuard = /)
  assert.match(clientSource, /composerHeightGuard\.install\(keyboard\?\.editor\)/)
  assert.match(stylesSource, /\[data-input-scroll\]\[data-kode-composer-trailing-sentinel\]\{margin-bottom:var\(--kode-composer-sentinel-offset,0px\)\}/)
})

test('only a trailing newline sentinel in the final rendered text qualifies', () => {
  const guard = loadGuard()
  const composer = html => element('DIV', [element('P', [element('SPAN', [text(html)])])])
  assert.equal(guard.hasTrailingSentinel(composer('draft\n\u200b')), true, 'Chrome zero-width sentinel')
  assert.equal(guard.hasTrailingSentinel(composer('draft\n\u00a0')), true, 'Safari no-break-space sentinel')
  assert.equal(guard.hasTrailingSentinel(composer('draft\u200b')), false)
  assert.equal(guard.hasTrailingSentinel(composer('draft\n')), false)

  const withBreak = element('DIV', [element('P', [element('SPAN', [text('draft\n\u200b')]), element('BR')])])
  assert.equal(guard.hasTrailingSentinel(withBreak), false, 'a trailing managed line break owns the tail')

  const withDecorator = element('DIV', [
    element('P', [element('SPAN', [text('draft\n\u200b')])]),
    element('SPAN', [], ['data-lexical-decorator']),
  ])
  assert.equal(guard.hasTrailingSentinel(withDecorator), false, 'a trailing decorator owns the tail')
})

test('the offset cancels at most one line and preserves real growth and min-height', () => {
  const { trailingSentinelOffset } = loadGuard()
  assert.equal(trailingSentinelOffset(100, 124, 24), 24)
  assert.equal(trailingSentinelOffset(100, 148, 24), 24, 'one real wrapped line stays visible')
  assert.equal(trailingSentinelOffset(36, 52, 24), 16, 'min-height absorbs part of the transient line')
  assert.equal(trailingSentinelOffset(52, 52, 24), 0, 'a pinned floor needs no compensation')
  assert.equal(trailingSentinelOffset(100, 90, 24), 0)
  assert.equal(trailingSentinelOffset(null, 124, 24), 0)
})

test('the guard binds the editor root and disconnects on cleanup', () => {
  const observers = []
  class MutationObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
    observe(target, options) { this.target = target; this.options = options }
    disconnect() { this.disconnected = true }
  }
  const guard = loadGuard({ MutationObserver })
  assert.equal(guard.install(undefined), undefined)

  const root = { isConnected: true, hasAttribute: () => false, closest: () => null, ownerDocument: null }
  let current = root
  let unregistered = false
  const editor = {
    getRootElement: () => current,
    registerRootListener: callback => { callback(current); return () => { unregistered = true } },
  }
  const cleanup = guard.install(editor)
  assert.equal(observers.length, 1)
  const options = observers[0].options
  for (const key of ['subtree', 'childList', 'characterData', 'attributes']) assert.equal(options[key], true)
  assert.deepEqual(Array.from(options.attributeFilter), ['data-composer-composing'])

  cleanup()
  assert.equal(unregistered, true)
  assert.equal(observers[0].disconnected, true)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: IME sentinel does not jump the composer while real growth and min-height stay intact', { skip: !CHROME_PATH }, async () => {
  const css = runtimeCss()
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
html,body{margin:0}
.test-card{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:712px;padding-top:8px;
  font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:14px;line-height:24px}
.test-scroll{max-height:336px;overflow-y:auto;margin-right:4px}
.test-grow{position:relative}
.test-input{box-sizing:border-box;min-height:36px;padding:4px 8px 0 14px;font-family:inherit;font-size:inherit;
  line-height:inherit;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;outline:none}
.test-input p{margin:0}
.test-card.hero .test-input{min-height:52px}
.test-row{box-sizing:border-box;height:44px;padding:4px 8px 8px}
</style>
<style id="kode-css">${css}</style>
</head>
<body>
<div id="card" class="test-card" data-composer-card>
  <div id="scroll" class="test-scroll" data-input-scroll>
    <div class="test-grow">
      <div id="input" class="test-input" data-composer-input></div>
    </div>
  </div>
  <div id="row" class="test-row"></div>
</div>
<script>${guardSource}</script>
<script>
  const input = document.getElementById('input')
  const scroll = document.getElementById('scroll')
  const card = document.getElementById('card')
  const row = document.getElementById('row')
  const setHtml = content => {
    const p = document.createElement('p')
    p.dir = 'auto'
    const span = document.createElement('span')
    span.setAttribute('data-lexical-text', 'true')
    span.textContent = content
    p.append(span)
    input.replaceChildren(p)
    return span.firstChild
  }
  setHtml('a\\nb\\n\\nc\\n')
  const editor = {
    getRootElement: () => input,
    registerRootListener: callback => { callback(input); return () => {} },
  }
  window.stopHeightGuard = composerHeightGuard.install(editor)
  window.heightHarness = {
    input, scroll, card, row, setHtml,
    composing(on) {
      if (on) input.setAttribute('data-composer-composing', '')
      else input.removeAttribute('data-composer-composing')
    },
    read() {
      const rect = element => element.getBoundingClientRect()
      return {
        card: rect(card).height,
        input: rect(input).height,
        scroll: rect(scroll).height,
        rowY: rect(row).y,
        adjusted: scroll.hasAttribute('data-kode-composer-trailing-sentinel'),
        offset: scroll.style.getPropertyValue('--kode-composer-sentinel-offset'),
        clientHeight: scroll.clientHeight,
        scrollHeight: scroll.scrollHeight,
        scrollTop: scroll.scrollTop,
      }
    },
    settle() {
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    },
  }
</script>
</body>
</html>`

  const dir = await mkdtemp(join(tmpdir(), 'kode-composer-height-'))
  const htmlPath = join(dir, 'composer-height.html')
  const userDataDir = join(dir, 'chrome-profile')
  await writeFile(htmlPath, html, 'utf8')

  const chrome = spawn(CHROME_PATH, [
    ...headlessArgs,
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let ws
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) { clearTimeout(timeout); resolve(match[1]) }
      })
      chrome.on('exit', code => { clearTimeout(timeout); reject(new Error(`Chrome exited early (${code}): ${stderr}`)) })
    })
    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json())
    ws = new WebSocket((targets.find(row => row.type === 'page') ?? targets[0]).webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (!message.id || !pending.has(message.id)) return
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Page.navigate', { url: pathToFileURL(htmlPath).href })
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ready = await cdp('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })
      if (ready.result.value === 'complete') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const result = await cdp('Runtime.evaluate', {
      expression: `(async () => {
        const h = window.heightHarness
        const out = {}
        out.initial = h.read()

        h.composing(true)
        let node = h.setHtml('a\\nb\\n\\ncd\\n\\u200b')
        await h.settle()
        out.trailing = h.read()

        node.nodeValue = 'a\\nb\\n\\ncd\\nline\\n\\u200b'
        await h.settle()
        out.realGrowth = h.read()

        h.composing(false)
        node.nodeValue = 'a\\nb\\n\\ncd\\nline\\n'
        await h.settle()
        out.committed = h.read()

        h.setHtml('a\\n')
        await h.settle()
        out.shortBefore = h.read()
        h.composing(true)
        h.setHtml('ad\\n\\u200b')
        await h.settle()
        out.shortComposing = h.read()

        h.composing(false)
        h.card.classList.add('hero')
        h.setHtml('a')
        await h.settle()
        out.heroBefore = h.read()
        h.composing(true)
        h.setHtml('ad\\n\\u200b')
        await h.settle()
        out.heroComposing = h.read()

        h.composing(false)
        h.card.classList.remove('hero')
        h.input.innerHTML = '<p dir="auto"><span data-lexical-text="true">draft\\n\\u200b</span><br></p>'
        await h.settle()
        h.composing(true)
        await h.settle()
        out.trailingBreak = h.read()

        h.composing(false)
        h.input.innerHTML = '<p dir="auto"><span data-lexical-text="true">draft\\n\\u200b</span></p><span data-lexical-decorator="true"></span>'
        await h.settle()
        h.composing(true)
        await h.settle()
        out.decorator = h.read()

        h.composing(false)
        h.setHtml('plain')
        await h.settle()
        h.composing(true)
        h.setHtml('plaind\\u200b')
        await h.settle()
        out.inline = h.read()
        return out
      })()`,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
    const states = result.result.value

    assert.equal(states.initial.card, 164)
    assert.equal(states.initial.input, 100)

    assert.equal(states.trailing.input, 124, 'the sentinel creates one transient line')
    assert.equal(states.trailing.card, 164, 'the card height stays fixed')
    assert.equal(states.trailing.rowY, states.initial.rowY)
    assert.equal(states.trailing.adjusted, true)
    assert.equal(states.trailing.offset, '-24px')
    assert.equal(states.trailing.clientHeight, states.trailing.scrollHeight)
    assert.equal(states.trailing.scrollTop, 0)

    assert.equal(states.realGrowth.input, 148)
    assert.equal(states.realGrowth.card, 188, 'real wrapped growth is preserved')
    assert.equal(states.realGrowth.offset, '-24px')
    assert.equal(states.committed.card, 188)
    assert.equal(states.committed.adjusted, false)
    assert.equal(states.committed.offset, '')

    assert.equal(states.shortBefore.card, 100)
    assert.equal(states.shortBefore.input, 36)
    assert.equal(states.shortComposing.card, 100, 'min-height growth is only partially offset')
    assert.equal(states.shortComposing.offset, '-16px')

    assert.equal(states.heroBefore.card, 116)
    assert.equal(states.heroComposing.card, 116)
    assert.equal(states.heroComposing.adjusted, false)
    assert.equal(states.heroComposing.offset, '')

    assert.equal(states.trailingBreak.adjusted, false, 'a trailing line break is not adjusted')
    assert.equal(states.trailingBreak.offset, '')
    assert.equal(states.decorator.adjusted, false, 'a trailing decorator is not adjusted')
    assert.equal(states.decorator.offset, '')
    assert.equal(states.inline.adjusted, false, 'a sentinel without a trailing newline is untouched')
  } finally {
    ws?.close()
    const exited = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill('SIGTERM')
    await exited
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
