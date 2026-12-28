import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { previewSessionLineage, registerWorkspacePreviewApi } from '../src/attachment-preview-api.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')

test('assistant file chips open cross-workspace DockKit tabs and load JavaScript, HTML and PNG over HTTP', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-preview-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home'), project = join(root, 'project'), child = join(root, 'child-project')
  await Promise.all([mkdir(home), mkdir(project), mkdir(child)])
  const fixtures = [
    ['tests.js', project, 'export const ok = true'],
    ['talk.html', child, '<!DOCTYPE html><html><head><title>Review</title></head><body><h1>Code review</h1></body></html>'],
    ['pond.png', project, png],
  ]
  for (const [name, directory, contents] of fixtures) await writeFile(join(directory, name), contents)
  const sessionId = 'bot-session'
  const links = { 'child-session': { parent: sessionId, child_node_id: 'local-node', parent_node_id: 'local-node' },
    'remote-child': { parent: sessionId, child_node_id: 'other-node', parent_node_id: 'local-node' } }
  const lineage = await previewSessionLineage(sessionId, links, async id => ({
    cwd: id === sessionId ? home : id === 'child-session' ? child : root, aliases: [],
  }), 'local-node')
  assert.deepEqual(lineage.related.map(row => row.id), [sessionId, 'child-session'])
  const routes = new Map()
  registerWorkspacePreviewApi({ webServer: { register: route => routes.set(route.path, route.handler) },
    connection: { admit: () => ({ rejection: 403 }) },
  }, async id => id === sessionId ? home : null, undefined, async () => ({ localPartner: true, roots: lineage.related.map(row => row.cwd) }))
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]
    // Exercise a carrier that strips Content-Length and supplies an authenticated peer.
    if (path.endsWith('/download')) {
      const head = res.writeHead.bind(res)
      res.writeHead = (status, headers = {}) => {
        const { 'content-length': _ignored, ...rest } = headers
        return head(status, rest)
      }
    }
    const peer = req.headers['sec-fetch-site'] === 'same-origin' ? { principal: { kind: 'owner' } } : undefined
    void routes.get(path)(req, res, peer).catch(error => res.destroy(error))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const fetchHost = (url, options, host) => {
    assert.equal(host, 'local')
    return fetch(origin + url, { ...options, headers: { 'sec-fetch-site': 'same-origin' } })
  }
  let tab, probed, hookSlots, cursor, effects
  const openedImages = []
  const scope = {
    h: (type, props, ...children) => ({ type, props, children }),
    ReferenceChip: 'reference-chip', UserTextRun: 'user-text',
    useMemo: fn => fn(), useMarkdownDelegate: () => ({}), MarkdownDelegateProvider: 'delegate',
    useMediaReferences: () => probed, normalizeMediaReference: path => path,
    remoteMediaTrigger: () => ({}), workspaceReferencePath: (cwd, path) => cwd + '/' + path,
    mediaSessionDirectory: () => home,
    avatarContext: { get: name => {
      assert.equal(name, 'sidebarRight')
      return { openTab: (kind, { params }) => { tab = { kind, navigation: { params } } } }
    } },
    React: { useCallback: fn => fn }, sharedStore: {}, useSyncExternalStore: () => null,
    probeMediaReference: async file => {
      const reply = await fetchHost(ui.workspaceFileUrl(file, 'stat'), {}, file.host)
      return reply.ok ? reply.json() : null
    },
    transport: null, window: {}, previewReferenceAction: () => undefined, previewMediaTrigger: () => ({}),
    attachmentKind: path => path.endsWith('.png') ? 'image' : 'file', Failure: 'failure',
    openKodeImageViewer: image => { openedImages.push(image) },
    fetchHost, AbortController, TextDecoder, URLSearchParams, kodeT: text => text,
    CSS: { escape: value => value }, clearTimeout, document: { addEventListener() {} },
    useState(initial) {
      const index = cursor++
      if (!(index in hookSlots)) hookSlots[index] = initial
      return [hookSlots[index], value => { hookSlots[index] = value }]
    },
    useEffect(fn) { if (effects) effects.push(fn) },
  }
  const ui = runInNewContext([
    section("  const videoPreviewTab", '  function previewMediaTrigger'),
    "const filePreviewTab = 'kode-file-preview'",
    section('  function NativeMediaReference', '  function workspaceReferencePath'),
    section('  function AssistantMediaReferences', '  function registerMediaMenus'),
    section('  async function readWorkspaceText', '  function mediaMention'),
    section('  function ConversationFilePreview', '  function InlineFileChat'),
    source.slice(source.indexOf('  function InlineFileChat'), source.indexOf('  function InlineFileChat') + source.slice(source.indexOf('  function InlineFileChat')).indexOf('\n  }') + 4),
    '({ AssistantMediaReferences, ConversationPreviewTab, InlineFileChat, NativeMediaReference, workspaceFileUrl, readWorkspaceText })',
  ].filter(Boolean).join('\n'), scope)
  for (const [name, directory, expected] of fixtures) {
    const messagePath = directory === project ? join(project, name) : name
    const info = await fetchHost(ui.workspaceFileUrl({ path: messagePath, sessionId }, 'stat'), {}, 'local').then(res => res.json())
    assert.equal(info.name, name)
    assert.equal(info.absolutePath, await realpath(join(directory, name)))
    probed = new Map([[messagePath, { ...info, path: info.absolutePath }]])
    const chip = ui.AssistantMediaReferences({ sessionId, native: 'native', useTurnData: () => ({}),
      node: { data: { status: 'settled', blocks: [] }, location: { turn: { status: 'closed' } } } })
    // Native markdown can dispatch the canonical path rather than the authored text.
    chip.props.openFile(info.absolutePath)
    assert.equal(tab.navigation.params.path, info.absolutePath)
    // The conversation-level native opener also resolves relative files from the session.
    tab = undefined
    const native = ui.InlineFileChat({ native: 'native', sessionId, cwd: home, openFile: () => assert.fail('delegated an authorized file') })
    await native.props.openFile(messagePath)
    assert.equal(tab.navigation.params.path, info.absolutePath)
    assert.equal(tab.kind, 'kode-file-preview')
    assert.equal(tab.navigation.params.sessionId, sessionId)
    assert.equal(tab.navigation.params.host, 'local')
    const { type: Preview, props } = ui.ConversationPreviewTab({ useTabInfo: () => ({ tab }) })
    hookSlots = []; cursor = 0; effects = []
    const first = Preview(props)
    const cleanups = effects.map(effect => effect())
    t.after(() => cleanups.forEach(cleanup => cleanup?.()))
    effects = null
    if (name.endsWith('.png')) {
      const [loading, button] = first.children.slice(-2)
      assert.equal(loading.props.role, 'status')
      assert.equal(loading.children[0], '正在读取…')
      assert.equal(button.type, 'button')
      assert.equal(button.props.className, 'kode-file-media-button')
      const image = button.children[0]
      assert.equal(image.type, 'img')
      assert.equal(image.props.style.display, 'none')
      button.props.onClick()
      assert.equal(openedImages.at(-1).src, image.props.src)
      image.props.onLoad()
      cursor = 0
      const [loadedStatus, loadedButton] = Preview(props).children.slice(-2)
      assert.equal(loadedStatus, false)
      assert.equal(loadedButton.children[0].props.style, undefined)
      image.props.onError()
      cursor = 0
      assert.equal(Preview(props).children.at(-1).type, 'failure')
      const nextFile = { ...props.file, path: join(project, 'next.png') }
      const next = ui.ConversationPreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: nextFile } } }) })
      assert.notEqual(next.props.key, props.key)
      hookSlots = []; cursor = 0
      assert.equal(next.type(next.props).children.at(-2).props.role, 'status')
      const response = await fetchHost(image.props.src, {}, 'local')
      assert.equal(response.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected)
      assert.equal((await fetch(origin + image.props.src, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
    } else {
      for (let i = 0; hookSlots[0] === null && !hookSlots[1] && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
      cursor = 0
      const render = (previewProps = props) => { cursor = 0; return Preview(previewProps) }
      const toggle = tree => findNode(tree, node => typeof node.props?.['aria-pressed'] === 'boolean')
      const tree = render()
      assert.equal(tree.children[0].props.inert, true)
      const body = tree.children.at(-1)
      assert.equal(body.type, name.endsWith('.html') ? 'iframe' : 'pre')
      if (body.type === 'iframe') {
        assert.equal(body.props.sandbox, '')
        assert.match(body.props.srcDoc, /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"/)
        assert.equal(toggle(tree).props['aria-pressed'], false)
        toggle(tree).props.onClick()
        const enabled = render()
        const frame = enabled.children.at(-1)
        assert.equal(frame.props.sandbox, 'allow-scripts')
        assert.doesNotMatch(frame.props.sandbox, /allow-same-origin/)
        assert.match(frame.props.srcDoc, /script-src 'unsafe-inline';.*connect-src 'none'/)
        assert.notEqual(frame.props.key, body.props.key)
        toggle(enabled).props.onClick()
        assert.equal(render().children.at(-1).props.sandbox, '')
        toggle(render()).props.onClick()
        assert.equal(render({ ...props, file: { ...props.file, path: 'next.HTML' } }).children.at(-1).props.sandbox, '')
        assert.equal(render().children.at(-1).props.sandbox, '')
        toggle(render()).props.onClick()
        hookSlots[0] += '\n'
        assert.equal(render().children.at(-1).props.sandbox, '')
        scope.window.kodeDesktop = {}
        scope.window.kodeHost = { version: 1 }
        assert.equal(render().children.at(-1).props.sandbox, 'allow-scripts')
        toggle(render()).props.onClick()
        assert.equal(render().children.at(-1).props.sandbox, '')
        assert.equal(render({ ...props, file: { ...props.file, path: 'next.htm' } }).children.at(-1).props.sandbox, 'allow-scripts')
        scope.window = {}
      } else {
        assert.ok(!toggle(tree))
        assert.equal(body.children[0], expected)
      }
    }
  }
  // The native mention seat says "missing" for paths outside its workspace.
  const mentioned = join(project, 'tests.js')
  const mentionProps = { node: { data: { path: mentioned, label: 'tests.js' } },
    raw: '@tests.js', sessionId, interactive: true, kind: 'file', usePathPresence: () => 'missing' }
  hookSlots = []; cursor = 0; effects = []
  assert.equal(ui.NativeMediaReference(mentionProps).type, 'user-text')
  const disposers = effects.map(effect => effect())
  effects = null
  for (let i = 0; !hookSlots[0] && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
  cursor = 0
  const mention = ui.NativeMediaReference(mentionProps)
  assert.equal(mention.type, 'reference-chip')
  mention.props.onActivate()
  assert.equal(tab.navigation.params.path, await realpath(mentioned))
  for (const dispose of disposers) dispose?.()

  await assert.rejects(ui.readWorkspaceText({ path: join(project, 'tests.js'), sessionId, host: 'local' }, undefined, 4))
  const remote = { path: join(project, 'tests.js'), sessionId, host: 'local', device: 'offline-device' }
  for (const action of ['stat', 'download', 'media', 'list', 'archive']) {
    assert.equal((await fetchHost(ui.workspaceFileUrl(remote, action), {}, 'local')).status, 404)
  }
  const forbidden = join(root, 'unrelated.js')
  await writeFile(forbidden, 'private')
  for (const action of ['stat', 'download', 'media', 'list', 'archive']) {
    assert.equal((await fetchHost(ui.workspaceFileUrl({ path: forbidden, sessionId: 'unavailable-remote' }, action), {}, 'local')).status, 404)
  }
})

function extractPreviewCss(rawStylesJs) {
  const marker = 'style.textContent = `'
  const start = rawStylesJs.indexOf(marker)
  assert.ok(start >= 0, 'styles.js defines style.textContent')
  const bodyStart = start + marker.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function findNode(node, predicate) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, predicate)
      if (hit) return hit
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  return findNode(node.children, predicate)
}

function renderVdomToHtml(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  }
  if (Array.isArray(node)) return node.map(renderVdomToHtml).join('')
  if (typeof node.type === 'function') return renderVdomToHtml(node.type(node.props ?? {}))
  if (typeof node.type !== 'string') return renderVdomToHtml(node.children)
  const attrs = Object.entries(node.props ?? {})
    .filter(([key, val]) => val != null && val !== false && typeof val !== 'function' && key !== 'key' && key !== 'style')
    .map(([key, val]) => {
      const attr = key === 'className' ? 'class' : key
      if (val === true || val === '') return attr
      return `${attr}="${String(val).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
    })
  const open = attrs.length ? `<${node.type} ${attrs.join(' ')}>` : `<${node.type}>`
  if (['img', 'input', 'br', 'hr'].includes(node.type)) return open
  return `${open}${renderVdomToHtml(node.children)}</${node.type}>`
}

function buildPreviewActionTrees() {
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    React: { Fragment: Symbol('Fragment') },
    useState: initial => [initial, () => {}],
    useEffect: () => {},
    fetchHost: () => new Promise(() => {}),
    workspaceFileUrl: (file, action) => `/api/kode/fs/${action}?path=${encodeURIComponent(file.path)}`,
    openConversationPreview: () => {},
    previewReferenceAction: () => () => {},
    downloadWorkspaceFile: () => {},
    previewMediaTrigger: () => ({}),
    IconFolderCloseRegular: () => ({ type: 'svg', props: { viewBox: '0 0 16 16' }, children: [] }),
    formatPreviewSize: size => `${size} B`,
    Failure: ({ text }) => ({ type: 'div', props: { role: 'alert' }, children: [text] }),
    attachmentKind: () => 'file',
    conversationMediaSource: file => `/api/kode/fs/media?path=${encodeURIComponent(file.path)}`,
    transport: null,
    navigator: { clipboard: { writeText: async () => {} } },
    window: {
      kodeDesktop: {
        revealPath: async () => {},
        openPath: async () => {},
      },
    },
    kodeT: text => text,
    useMarkdownDelegate: () => ({}),
  }
  const ui = runInNewContext([
    section('  function ConversationDirectoryPreview', '  function InlineFileChat'),
    '({ ConversationDirectoryPreview, ConversationFilePreview })',
  ].join('\n'), scope)

  const fileTree = ui.ConversationFilePreview({
    file: { path: '/workspace/src/preview-target.ts', sessionId: 's-1', host: 'local' },
  })
  scope.useState = (() => {
    const values = [
      false,
      {
        atRoot: false,
        entries: [
          { name: 'typography-config.js', kind: 'file', size: 128 },
        ],
      },
      false,
    ]
    let idx = 0
    return initial => [idx < values.length ? values[idx++] : initial, () => {}]
  })()
  const dirTree = ui.ConversationDirectoryPreview({
    file: {
      path: '/workspace/src/components',
      sessionId: 's-1',
      host: 'local',
      trail: ['/workspace', `/workspace/${'long-directory-segment-'.repeat(8)}end`],
    },
  })
  return { fileTree, dirTree }
}

test('ConversationFilePreview and ConversationDirectoryPreview render unified .kode-preview-actions controls and box-model CSS contract', () => {
  const { fileTree, dirTree } = buildPreviewActionTrees()
  const fileActions = findNode(fileTree, node => node.props?.className === 'kode-preview-actions')
  assert.ok(fileActions, 'file preview renders .kode-preview-actions')
  const fileControls = fileActions.children.filter(Boolean)
  assert.deepEqual(
    fileControls.map(node => [node.type, node.children.join('')]),
    [
      ['a', '下载原文件'],
      ['button', '复制路径'],
      ['button', '显示文件位置'],
      ['button', '添加到对话'],
    ],
  )

  const dirActions = findNode(dirTree, node => node.props?.className === 'kode-preview-actions')
  assert.ok(dirActions, 'directory preview renders .kode-preview-actions')
  const dirControls = dirActions.children.filter(Boolean)
  assert.deepEqual(
    dirControls.map(node => [node.type, node.children.join('')]),
    [
      ['button', '下载 ZIP'],
      ['button', '复制路径'],
      ['button', '添加到对话'],
      ['button', '打开文件夹'],
    ],
  )

  for (const cssSource of [stylesSource, source]) {
    assert.match(cssSource, /\.kode-preview button,\.kode-preview-actions a\{[^}]*box-sizing:border-box;[^}]*min-height:26px;margin:0;padding:2px 7px;/)
    assert.match(cssSource, /\.kode-preview-actions :is\(button,a\)\{flex:none;height:26px;line-height:1;white-space:nowrap;border-color:var\(--dsw-alias-border-l,var\(--dsw-alias-border-l2\)\)\}/)
    assert.match(cssSource, /\.kode-preview :is\(button,a\):hover\{background:var\(--dsw-alias-interactive-bg-hover\);color:inherit;text-decoration:none\}/)
    assert.match(cssSource, /\.kode-preview :is\(button,a,input\):focus-visible\{outline:var\(--dsw-focus-ring-width,2px\) solid var\(--dsw-focus-ring-color,var\(--dsw-alias-accent-primary,var\(--dsw-alias-state-business-primary,#3d6ff5\)\)\);outline-offset:1px\}/)
  }
})

const CHROME_PATH = resolveChrome()

test('headless Chromium box-model: .kode-preview-actions <a> and <button> match height, top, and bottom to 0px across rest, wrap, hover, and focus-visible', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-preview-align-chrome-' })

  let ws
  try {
    const port = chrome.port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(res => res.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    ws.addEventListener('close', event => {
      for (const { reject, method } of pending.values()) reject(new Error(`CDP closed (${event.code}) during ${method}`))
      pending.clear()
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method: method + ' ' + params.expression?.slice(0, 90) })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 720, deviceScaleFactor: 2, mobile: false })

    const { fileTree, dirTree } = buildPreviewActionTrees()
    const css = extractPreviewCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-focus-ring-width: 2px;
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-module-platform: #22252b;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-secondary: #a9b1bd;
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
    --dsw-alias-state-business-primary: #3d6ff5;
  }
  body {
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif;
    font-size: 14px;
    line-height: 1.5;
    background: var(--dsw-alias-bg-base);
    color: var(--dsw-alias-label-primary);
  }
  /* Simulate hostile external anchor defaults to ensure .kode-preview-actions overrides them */
  a { color: #1d4ed8; text-decoration: underline; }
  a:hover { color: #2563eb; text-decoration: underline; }
  button, input, select, textarea { font-family: inherit; }
  #wide-pane { width: 680px; }
  #narrow-pane { width: 250px; margin-top: 16px; }
  #dir-pane { width: 680px; margin-top: 16px; }
  ${css}
</style>
</head>
<body>
  <div id="wide-pane">${renderVdomToHtml(fileTree)}</div>
  <div id="narrow-pane">${renderVdomToHtml(fileTree)}</div>
  <div id="dir-pane">${renderVdomToHtml(dirTree)}</div>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
      }
      ws.addEventListener('message', onMsg)
    })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await Promise.race([loaded, new Promise(resolve => setTimeout(resolve, 300))])

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    for (const dpr of [1, 2]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 720, deviceScaleFactor: dpr, mobile: false })
      const metrics = await evalJs(`(() => {
        const sampleControls = rootSelector => [...document.querySelectorAll(rootSelector + ' .kode-preview-actions > *')].map(el => {
          const rect = el.getBoundingClientRect()
          const cs = getComputedStyle(el)
          const range = document.createRange()
          range.selectNodeContents(el)
          const textRect = range.getBoundingClientRect()
          return {
            tag: el.tagName.toLowerCase(),
            label: el.textContent.trim(),
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            width: rect.width,
            height: rect.height,
            textCenterY: (textRect.top + textRect.bottom) / 2,
            boxSizing: cs.boxSizing,
            computedHeight: cs.height,
            lineHeight: cs.lineHeight,
            whiteSpace: cs.whiteSpace,
            flex: cs.flex,
            borderTopWidth: cs.borderTopWidth,
            borderBottomWidth: cs.borderBottomWidth,
            borderTopColor: cs.borderTopColor,
            color: cs.color,
            textDecorationLine: cs.textDecorationLine,
          }
        })
        const dirRow = document.querySelector('#dir-pane .kode-dir-row')
        const trailButtons = [...document.querySelectorAll('#dir-pane .kode-preview-trail button')]
        const dirHeader = document.querySelector('#dir-pane .kode-preview-header').getBoundingClientRect()
        return {
          wide: sampleControls('#wide-pane'),
          narrow: sampleControls('#narrow-pane'),
          dir: sampleControls('#dir-pane'),
          dirRowHeight: dirRow.getBoundingClientRect().height,
          shortTrailHeight: trailButtons[0].getBoundingClientRect().height,
          longTrailHeight: trailButtons.at(-1).getBoundingClientRect().height,
          longTrailFitsHeader: trailButtons.at(-1).getBoundingClientRect().right <= dirHeader.right,
        }
      })()`)

      assert.equal(metrics.wide.length, 4)
      assert.equal(metrics.wide[0].tag, 'a')
      const anchor = metrics.wide[0]
      assert.equal(anchor.height, 26, `DPR=${dpr}: download <a> must be exactly 26px tall`)
      for (const item of metrics.wide) {
        assert.equal(item.height, 26, `DPR=${dpr} ${item.label}: height must be 26px`)
        assert.equal(item.top, anchor.top, `DPR=${dpr} ${item.label}: top must match <a> with 0px delta`)
        assert.equal(item.bottom, anchor.bottom, `DPR=${dpr} ${item.label}: bottom must match <a> with 0px delta`)
        assert.ok(Math.abs(item.textCenterY - anchor.textCenterY) <= 0.5, `DPR=${dpr} ${item.label}: text baseline center matches <a>`)
        assert.equal(item.boxSizing, 'border-box')
        assert.equal(item.computedHeight, '26px')
        assert.equal(item.lineHeight, '12px')
        assert.equal(item.whiteSpace, 'nowrap')
        assert.equal(item.flex, '0 0 auto')
        assert.equal(item.borderTopWidth, '1px')
        assert.equal(item.borderBottomWidth, '1px')
        assert.equal(item.borderTopColor, anchor.borderTopColor)
        assert.notEqual(item.borderTopColor, 'rgba(0, 0, 0, 0)')
        assert.equal(item.color, anchor.color)
        assert.equal(item.textDecorationLine, 'none')
      }

      // Wrapped narrow toolbar: every action pill stays 26px tall and aligns 0px within its wrapped flex row
      const rowsByTop = new Map()
      for (const item of metrics.narrow) {
        assert.equal(item.height, 26, `DPR=${dpr} narrow ${item.label}: height stays 26px without internal text wrap`)
        const row = rowsByTop.get(item.top) ?? []
        row.push(item)
        rowsByTop.set(item.top, row)
      }
      assert.ok(rowsByTop.size >= 2, 'narrow container wraps actions onto multiple rows')
      for (const row of rowsByTop.values()) {
        for (const item of row) {
          assert.equal(item.top, row[0].top)
          assert.equal(item.bottom, row[0].bottom)
        }
      }

      // Directory preview actions & rows stay aligned and unclipped
      for (const item of metrics.dir) {
        assert.equal(item.height, 26)
        assert.equal(item.top, metrics.dir[0].top)
        assert.equal(item.bottom, metrics.dir[0].bottom)
      }
      assert.ok(metrics.dirRowHeight >= 30, 'directory entry row preserves >=30px min-height')
      assert.equal(metrics.shortTrailHeight, 26, 'single-line breadcrumb button stays 26px')
      assert.ok(metrics.longTrailHeight > 26 && metrics.longTrailFitsHeader, 'long breadcrumb path wraps inside header without overflow')
    }

    // Verify :hover parity between <a> and <button>
    const hoverSample = async index => {
      const target = await evalJs(`(() => {
        const el = document.querySelectorAll('#wide-pane .kode-preview-actions > *')[${index}]
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
      return evalJs(`(() => {
        const el = document.querySelectorAll('#wide-pane .kode-preview-actions > *')[${index}]
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          matchesHover: el.matches(':hover'),
          height: r.height,
          top: r.top,
          bottom: r.bottom,
          backgroundColor: cs.backgroundColor,
          borderTopColor: cs.borderTopColor,
          color: cs.color,
          textDecorationLine: cs.textDecorationLine,
        }
      })()`)
    }
    const anchorHover = await hoverSample(0)
    const buttonHover = await hoverSample(1)
    assert.equal(anchorHover.matchesHover, true)
    assert.equal(buttonHover.matchesHover, true)
    assert.equal(anchorHover.height, 26)
    assert.equal(buttonHover.height, 26)
    assert.equal(anchorHover.top, buttonHover.top)
    assert.equal(anchorHover.bottom, buttonHover.bottom)
    assert.equal(anchorHover.backgroundColor, buttonHover.backgroundColor)
    assert.notEqual(anchorHover.backgroundColor, 'rgba(0, 0, 0, 0)')
    assert.equal(anchorHover.borderTopColor, buttonHover.borderTopColor)
    assert.equal(anchorHover.color, buttonHover.color)
    assert.equal(anchorHover.textDecorationLine, 'none')
    assert.equal(buttonHover.textDecorationLine, 'none')

    // Verify keyboard :focus-visible outline/border parity between <a> and <button>
    await evalJs(`document.activeElement?.blur?.()`)
    const pressTab = async () => {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
      return evalJs(`(() => {
        const el = document.activeElement
        const cs = getComputedStyle(el)
        return {
          tag: el.tagName.toLowerCase(),
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
          outlineColor: cs.outlineColor,
          outlineOffset: cs.outlineOffset,
          borderTopColor: cs.borderTopColor,
        }
      })()`)
    }
    const anchorFocus = await pressTab()
    const buttonFocus = await pressTab()
    assert.equal(anchorFocus.tag, 'a')
    assert.equal(buttonFocus.tag, 'button')
    assert.equal(anchorFocus.matchesFocusVisible, true)
    assert.equal(buttonFocus.matchesFocusVisible, true)
    assert.equal(anchorFocus.outlineStyle, 'solid')
    assert.equal(anchorFocus.outlineWidth, '2px')
    assert.equal(anchorFocus.outlineOffset, '1px')
    assert.equal(anchorFocus.outlineColor, 'rgb(61, 111, 245)')
    assert.deepEqual(
      {
        outlineStyle: anchorFocus.outlineStyle,
        outlineWidth: anchorFocus.outlineWidth,
        outlineColor: anchorFocus.outlineColor,
        outlineOffset: anchorFocus.outlineOffset,
        borderTopColor: anchorFocus.borderTopColor,
      },
      {
        outlineStyle: buttonFocus.outlineStyle,
        outlineWidth: buttonFocus.outlineWidth,
        outlineColor: buttonFocus.outlineColor,
        outlineOffset: buttonFocus.outlineOffset,
        borderTopColor: buttonFocus.borderTopColor,
      },
    )
    const artifact = process.env.KODE_PREVIEW_CHROME_ARTIFACT
    const mobile = artifact ? readFileSync('/tmp/kode-ui-mockups/mobile-affectui/preview.html', 'utf8')
      : '<html><body><main></main><script>document.querySelector("main").textContent = "Script rendered"</script></body></html>'
    const identity = JSON.stringify(['/tmp/mobile-affectui/preview.html', 'local', undefined, 's'])
    const fixtureHtml = `<!doctype html>
      <style>${css}
        body{margin:0;background:#f4f5f7;color:#252830;font:14px system-ui;
          --dsw-alias-label-primary:#252830;--dsw-alias-label-secondary:#535968;
          --dsw-alias-bg-module-platform:#fff;--dsw-alias-border-l:#aab0bd}
        body.dark{background:#15171c;color:#f5f6f8;
          --dsw-alias-label-primary:#f5f6f8;--dsw-alias-label-secondary:#acb3c2;
          --dsw-alias-bg-module-platform:#262933;--dsw-alias-border-l:#686e7e}
        [role=tab]{width:max-content;padding:10px 16px} .kode-preview-tab{height:675px}
      </style><div role="tab" tabindex="0" aria-selected="true"><span>preview.html</span></div><div id="fixture"></div>`
    const fixtureScript = `(() => {
      const path = '/tmp/mobile-affectui/preview.html'
      const identity = ${JSON.stringify(identity)}
      window.kodeDesktop = { revealPath: async () => {} }
      window.kodeHost = { version: 1 }
      document.querySelector('[role=tab] span').dataset.kodePreviewTitle = identity
      const render = (tag, props, ...children) => {
        const el = document.createElement(tag)
        for (const [key, value] of Object.entries(props ?? {})) {
          if (value == null || key === 'key') continue
          if (key === 'className') el.className = value
          else if (key === 'style') Object.assign(el.style, { ...value, left: value.left + 'px' })
          else if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
          else if (key === 'inert') el.inert = value
          else el.setAttribute(key === 'srcDoc' ? 'srcdoc' : key, value)
        }
        for (const child of children) if (child != null && child !== false) el.append(child)
        return el
      }
      const h = render
      const values = [${JSON.stringify(mobile)}]
      const effects = []
      let cursor = 0
      const useState = initial => {
        const index = cursor++
        if (!(index in values)) values[index] = initial
        return [values[index], value => {
          values[index] = value
          const card = document.querySelector('.kode-preview-glass')
          card.inert = value === null
          card.style.left = (value ?? 8) + 'px'
        }]
      }
      const useEffect = effect => effects.push(effect)
      const attachmentKind = () => 'file', conversationMediaSource = () => '', transport = null
      const previewReferenceAction = () => () => {}, previewMediaTrigger = () => ({})
      const workspaceFileUrl = () => '#', kodeT = text => text
      const useMarkdownDelegate = () => ({})
      ${section('  function ConversationFilePreview', '  function InlineFileChat')}
      document.querySelector('#fixture').append(ConversationFilePreview({ file: { path, host: 'local', sessionId: 's' }, tabPreview: true }))
      effects[0]()
    })()`
    const fixtureServer = createServer((req, res) => {
      if (req.url === '/fixture.js') {
        res.setHeader('Content-Type', 'application/javascript')
        res.end(fixtureScript)
      } else {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(fixtureHtml + '<script src="/fixture.js"></script>')
      }
    })
    fixtureServer.listen(0, '127.0.0.1')
    await once(fixtureServer, 'listening')
    try {
      const loading = new Promise(resolve => {
        const listener = event => {
          if (JSON.parse(String(event.data)).method !== 'Page.loadEventFired') return
          ws.removeEventListener('message', listener)
          resolve()
        }
        ws.addEventListener('message', listener)
      })
      await cdp('Page.navigate', { url: `http://127.0.0.1:${fixtureServer.address().port}/` })
      await Promise.race([loading, new Promise(resolve => setTimeout(resolve, 2000))])
    } finally {
      fixtureServer.close()
    }
    const point = selector => evalJs(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    const move = async selector => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(selector) })
    const hidden = () => evalJs("document.querySelector('.kode-preview-glass').inert")
    const bodyTop = () => evalJs("document.querySelector('iframe').getBoundingClientRect().top")
    const capture = async name => {
      if (artifact) {
        const frame = await cdp('Page.captureScreenshot', { format: 'png' })
        await writeFile(artifact + '-' + name + '.png', Buffer.from(frame.data, 'base64'))
      }
    }
    assert.equal(await evalJs("document.querySelector('iframe').getAttribute('sandbox')"), 'allow-scripts')
    const initialTop = await bodyTop()
    assert.equal(initialTop, await evalJs("document.querySelector('[role=tab]').getBoundingClientRect().bottom"))
    for (const theme of ['light', 'dark']) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 800, y: 12 })
      await evalJs(`document.body.className = '${theme}'`)
      assert.equal(await hidden(), true)
      await capture(theme + '-hidden')
      await move('[role=tab] span')
      assert.equal(await hidden(), false)
      assert.equal(await bodyTop(), initialTop)
      await move('.kode-preview-glass a')
      await new Promise(resolve => setTimeout(resolve, 180))
      assert.equal(await hidden(), false)
      assert.ok(await evalJs(`(() => {
        const card = document.querySelector('.kode-preview-glass')
        const bounds = card.getBoundingClientRect()
        const actions = card.querySelector('.kode-preview-actions')
        return bounds.left >= 0 && bounds.right <= innerWidth && actions.scrollWidth === actions.clientWidth
      })()`))
      await capture(theme + '-hover')
      await evalJs("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      assert.equal(await hidden(), true)
    }
    await evalJs("document.querySelector('[role=tab]').focus()")
    assert.equal(await hidden(), false)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' })
    assert.equal(await evalJs("document.activeElement.tagName"), 'A')
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' })
    assert.equal(await hidden(), true)
    assert.equal(await evalJs("document.activeElement.getAttribute('role')"), 'tab')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
