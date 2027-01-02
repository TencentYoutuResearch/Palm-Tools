import { readSection } from '../scripts/client-section.js'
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
const stylesSource = readSection('styles.js')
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
    '({ AssistantMediaReferences, ConversationPreviewTab, InlineFileChat, NativeMediaReference, workspaceFileUrl, readWorkspaceText, buildSandboxedHtmlPreviewDoc })',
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
        assert.match(body.props.srcDoc, /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">/)
        assert.equal(toggle(tree).props['aria-pressed'], false)
        toggle(tree).props.onClick()
        const enabled = render()
        const frame = enabled.children.at(-1)
        assert.equal(frame.props.sandbox, 'allow-scripts allow-forms')
        for (const forbidden of ['allow-same-origin', 'allow-top-navigation', 'allow-modals']) {
          assert.equal(frame.props.sandbox.includes(forbidden), false, `sandbox must not include ${forbidden}`)
        }
        assert.match(frame.props.srcDoc, /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="[^"]*script-src 'unsafe-inline'[^"]*connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">/)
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
        assert.equal(render().children.at(-1).props.sandbox, 'allow-scripts allow-forms')
        toggle(render()).props.onClick()
        assert.equal(render().children.at(-1).props.sandbox, '')
        assert.equal(render({ ...props, file: { ...props.file, path: 'next.htm' } }).children.at(-1).props.sandbox, 'allow-scripts allow-forms')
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
  if (typeof node.type === 'function') {
    const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
    return renderVdomToHtml(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
  }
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

function buildPreviewActionTrees({ withPrimitives = true } = {}) {
  const REACT_ELEMENT = Symbol.for('react.element')
  const h = (type, props, ...children) => {
    if (type && typeof type === 'object' && type.$$typeof === REACT_ELEMENT) {
      throw new TypeError('Invalid React element type: received a React element instead of a component')
    }
    return { $$typeof: REACT_ELEMENT, type, props: props ?? {}, children: children.flat(Infinity) }
  }
  const DshButton = ({ variant = 'ghost', size = 'md', className, children, ...rest }) => h('button', {
    'data-dsh-button': 'true',
    'data-variant': variant,
    'data-size': size,
    className,
    ...rest,
  }, children)
  const DshCheckbox = ({ checked, onChange, label, className }) => h('label', {
    'data-dsh-checkbox': 'true',
    className,
  }, h('input', { type: 'checkbox', checked, onChange: event => onChange?.(event.target.checked) }), h('span', null, label))
  const iconBtnCalls = []
  const MockKodeIconButton = ({ icon, label, className, onClick }) => {
    iconBtnCalls.push({ label, icon })
    assert.notEqual(icon?.$$typeof, REACT_ELEMENT, `KodeIconButton(${label}) must not receive a React element`)
    assert.equal(typeof icon, 'function', `KodeIconButton(${label}) icon must be a component function`)
    return h('button', { type: 'button', className, 'aria-label': label, onClick }, h(icon, { size: 16 }))
  }
  const scope = {
    h,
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
    ...(withPrimitives ? { Button: DshButton, Checkbox: DshCheckbox, KodeIconButton: MockKodeIconButton } : {}),
  }
  const ui = runInNewContext([
    section('  function ConversationDirectoryPreview', '  function InlineFileChat'),
    '({ ConversationDirectoryPreview, ConversationFilePreview, buildSandboxedHtmlPreviewDoc })',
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
  return { fileTree, dirTree, ui, iconBtnCalls }
}

test('buildSandboxedHtmlPreviewDoc preserves leading DOCTYPE, injects strict CSP inside <head>, and handles BOM, casing, missing tags, and adversarial markup', () => {
  const { ui } = buildPreviewActionTrees()
  const { buildSandboxedHtmlPreviewDoc } = ui
  const expectedCsp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">'
  assert.ok(expectedCsp.includes("form-action 'none'"))

  // 1) Standard HTML5 document: <!doctype html> stays first, CSP (including form-action 'none') is first child inside <head>
  const standard = buildSandboxedHtmlPreviewDoc('<!doctype html>\n<html lang="zh-CN">\n<head>\n  <meta charset="utf-8">\n</head>\n<body><button onclick="ok()">Click</button></body>\n</html>')
  assert.ok(standard.includes("form-action 'none'"))
  assert.ok(standard.startsWith('<!doctype html>\n<html lang="zh-CN">\n<head>' + expectedCsp + '\n  <meta charset="utf-8">'))

  // 2) UTF-8 BOM + leading whitespace/comments + uppercase <!DOCTYPE HTML> / <HTML> / <HEAD>
  const bomUpper = buildSandboxedHtmlPreviewDoc('\uFEFF  \n<!-- header -->\n<!DOCTYPE HTML>\n<HTML>\n<HEAD data-note="a>b"><TITLE>Demo</TITLE></HEAD><BODY></BODY></HTML>')
  assert.equal(bomUpper.includes('\uFEFF'), false, 'strips leading UTF-8 BOM')
  assert.match(bomUpper, /^\s*<!-- header -->\n<!DOCTYPE HTML>\n<HTML>\n<HEAD data-note="a>b">/)
  assert.ok(bomUpper.includes('<HEAD data-note="a>b">' + expectedCsp + '<TITLE>Demo</TITLE>'))

  // 3) Has <!doctype html> + <html>, but no <head>
  const noHeadWithHtml = buildSandboxedHtmlPreviewDoc('<!doctype html><html class="dark"><body><p>Hi</p></body></html>')
  assert.equal(noHeadWithHtml, `<!doctype html><html class="dark"><head>${expectedCsp}</head><body><p>Hi</p></body></html>`)

  // 4) Has <html> without <!doctype> and without <head>
  const htmlOnly = buildSandboxedHtmlPreviewDoc('<html><body><p>Hi</p></body></html>')
  assert.equal(htmlOnly, `<html><head>${expectedCsp}</head><body><p>Hi</p></body></html>`)

  // 5) Has <!doctype html> + <head>, but no <html>
  const headWithoutHtml = buildSandboxedHtmlPreviewDoc('<!DOCTYPE html><HEAD><style>body{margin:0}</style></HEAD><body>Hi</body>')
  assert.equal(headWithoutHtml, `<!DOCTYPE html><HEAD>${expectedCsp}<style>body{margin:0}</style></HEAD><body>Hi</body>`)

  // 6) Has <!doctype html> without <html> or <head>
  const doctypeFragment = buildSandboxedHtmlPreviewDoc('<!doctype html><main><button>Run</button></main>')
  assert.equal(doctypeFragment, `<!doctype html><head>${expectedCsp}</head><main><button>Run</button></main>`)

  // 7) Pure HTML fragment (no <!doctype>, no <html>, no <head>)
  const fragment = buildSandboxedHtmlPreviewDoc('<div><span>Fragment</span></div>')
  assert.equal(fragment, `<head>${expectedCsp}</head><div><span>Fragment</span></div>`)

  // 8) Author HTML with permissive CSP meta: strict CSP meta precedes author meta so intersection keeps strict policy
  const authorCsp = '<meta http-equiv="Content-Security-Policy" content="default-src * \'unsafe-inline\'; connect-src *">'
  const withAuthorCsp = buildSandboxedHtmlPreviewDoc(`<!doctype html><html><head>${authorCsp}</head><body></body></html>`)
  const strictIdx = withAuthorCsp.indexOf(expectedCsp)
  const authorIdx = withAuthorCsp.indexOf(authorCsp)
  assert.ok(strictIdx > 0 && strictIdx < authorIdx, 'strict CSP meta is injected before author CSP meta')

  // 9) Adversarial comment/attribute traps must not trick injector into placing CSP inside comments or after scripts
  const fakeHeadInComment = buildSandboxedHtmlPreviewDoc('<!doctype html><!-- <head> --><body><script>window.ran=1</script><head></head></body>')
  assert.ok(fakeHeadInComment.startsWith(`<!doctype html><head>${expectedCsp}</head><!-- <head> --><body><script>`))

  const abruptEmptyComment = buildSandboxedHtmlPreviewDoc('<!doctype html><!--><script>window.ran=1</script><head></head><!-- -->')
  assert.ok(abruptEmptyComment.startsWith(`<!doctype html><head>${expectedCsp}</head><!--><script>`))

  const bangEndComment = buildSandboxedHtmlPreviewDoc('<!doctype html><!-- x --!><script>window.ran=1</script><head></head><!-- -->')
  assert.ok(bangEndComment.startsWith(`<!doctype html><head>${expectedCsp}</head><!-- x --!><script>`))

  const unquotedQuoteAttr = buildSandboxedHtmlPreviewDoc('<!doctype html><head data-x=1"2><script>window.ran=1</script><div a="></head>')
  assert.ok(unquotedQuoteAttr.startsWith(`<!doctype html><head data-x=1"2>${expectedCsp}<script>`))

  // 10) Whitespace-free <!doctypehtml> / <!doctype/foo>, '>' inside doctype quotes, and <svg>/<math> root fragments
  const tightDoctype = buildSandboxedHtmlPreviewDoc('<!doctypehtml><p>tight</p>')
  assert.equal(tightDoctype, `<!doctypehtml><head>${expectedCsp}</head><p>tight</p>`)

  const slashDoctype = buildSandboxedHtmlPreviewDoc('<!doctype/foo><html><head><title>x</title></head></html>')
  assert.equal(slashDoctype, `<!doctype/foo><html><head>${expectedCsp}<title>x</title></head></html>`)

  const gtInDoctypeQuote = buildSandboxedHtmlPreviewDoc('<!DOCTYPE html SYSTEM "a>b"><script>window.ran=1</script><head></head>')
  assert.equal(gtInDoctypeQuote, `<!DOCTYPE html SYSTEM "a><head>${expectedCsp}</head>b"><script>window.ran=1</script><head></head>`)

  const svgRoot = buildSandboxedHtmlPreviewDoc('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>')
  assert.equal(svgRoot, `<head>${expectedCsp}</head><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`)

  const doctypeMathRoot = buildSandboxedHtmlPreviewDoc('<!doctype html><math><mi>x</mi></math>')
  assert.equal(doctypeMathRoot, `<!doctype html><head>${expectedCsp}</head><math><mi>x</mi></math>`)

  for (const cssSource of [stylesSource, source]) {
    assert.match(cssSource, /\.kode-file-preview\{display:flex;flex-direction:column\}/)
    assert.match(cssSource, /\.kode-file-preview iframe\{[^}]*flex:1 1 auto;min-height:0;width:100%;border:0\}/)
  }
})

test('ConversationFilePreview and ConversationDirectoryPreview render unified .kode-preview-actions controls (DSH Button + Checkbox + theme tokens, no #0a84ff)', () => {
  const { fileTree, dirTree, iconBtnCalls } = buildPreviewActionTrees()
  const resolveNode = node => (typeof node?.type === 'function' ? resolveNode(node.type({ ...(node.props ?? {}), children: node.children })) : node)
  const upButton = findNode(dirTree, node => typeof node?.type === 'function' && node.props?.className === 'kode-preview-up')
  assert.ok(upButton, 'directory preview renders parent button via KodeIconButton')
  resolveNode(upButton)
  assert.ok(iconBtnCalls.some(call => call.label === '上一级' && typeof call.icon === 'function'), 'parent KodeIconButton receives a component function, not a React element')
  const fileActions = findNode(fileTree, node => node.props?.className === 'kode-preview-actions')
  assert.ok(fileActions, 'file preview renders .kode-preview-actions')
  const fileControls = fileActions.children.filter(Boolean).map(resolveNode)
  assert.deepEqual(
    fileControls.map(node => [node.type, node.children.join('')]),
    [
      ['a', '下载原文件'],
      ['button', '复制路径'],
      ['button', '显示文件位置'],
      ['button', '添加到对话'],
    ],
  )
  for (const btn of fileControls.slice(1)) {
    assert.equal(btn.props['data-dsh-button'], 'true', 'file preview actions use upstream DSH Button')
    assert.equal(btn.props['data-variant'], 'outline')
    assert.equal(btn.props['data-size'], 'sm')
  }

  const dirActions = findNode(dirTree, node => node.props?.className === 'kode-preview-actions')
  assert.ok(dirActions, 'directory preview renders .kode-preview-actions')
  const dirControls = dirActions.children.filter(Boolean).map(resolveNode)
  assert.deepEqual(
    dirControls.map(node => [node.type, node.children.join('')]),
    [
      ['button', '下载 ZIP'],
      ['button', '复制路径'],
      ['button', '添加到对话'],
      ['button', '打开文件夹'],
    ],
  )
  for (const btn of dirControls) {
    assert.equal(btn.props['data-dsh-button'], 'true', 'directory preview actions use upstream DSH Button')
    assert.equal(btn.props['data-variant'], 'outline')
    assert.equal(btn.props['data-size'], 'sm')
  }

  const filterCheckbox = findNode(dirTree, node => typeof node?.type === 'function' && node.props?.className === 'kode-dir-filter')
  assert.ok(filterCheckbox, 'directory preview uses DSH Checkbox for hidden files filter')
  assert.equal(resolveNode(filterCheckbox).props['data-dsh-checkbox'], 'true')

  for (const cssSource of [stylesSource, source]) {
    assert.ok(!cssSource.includes('#0a84ff'), 'styles must not hardcode #0a84ff')
    assert.match(cssSource, /\.kode-preview-glass button\[aria-pressed=true\]::before\{[^}]*background:var\(--dsw-alias-state-business-primary\)/)
    assert.match(cssSource, /@media\(prefers-reduced-transparency:reduce\)\{\.kode-preview-header,\.kode-preview \.kode-preview-glass\{background:var\(--dsw-alias-bg-layer-2,var\(--dsw-alias-bg-base\)\);backdrop-filter:none;-webkit-backdrop-filter:none\}\}/)
    assert.match(cssSource, /@media\(prefers-contrast:more\)\{\.kode-preview-header,\.kode-preview \.kode-preview-glass\{background:var\(--dsw-alias-bg-layer-2,var\(--dsw-alias-bg-base\)\);border:1px solid var\(--kode-a11y-border,var\(--dsw-alias-border-l2\)\);backdrop-filter:none;-webkit-backdrop-filter:none\}\}/)
    assert.match(cssSource, /\.kode-preview button,\.kode-preview-actions a\{[^}]*box-sizing:border-box;[^}]*min-height:28px;margin:0;padding:0 10px;/)
    assert.match(cssSource, /\.kode-preview-actions :is\(button,a\)\{flex:none;height:28px;min-height:28px;padding:0 10px;line-height:18px;white-space:nowrap;border:1px solid var\(--dsw-alias-border-l2\);border-radius:var\(--dsw-radius-sm,6px\);box-shadow:none\}/)
    assert.match(cssSource, /\.kode-preview :is\(button,a\):hover\{background:var\(--dsw-alias-interactive-bg-hover\);color:inherit;text-decoration:none\}/)
    assert.match(cssSource, /\.kode-preview :is\(button,a,input\):focus-visible\{outline:var\(--dsw-focus-ring-width,2px\) solid var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary,#3d6ff5\)\);outline-offset:1px\}/)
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
      assert.equal(anchor.height, 28, `DPR=${dpr}: download <a> must be exactly 28px tall (DSH Button sm)`)
      for (const item of metrics.wide) {
        assert.equal(item.height, 28, `DPR=${dpr} ${item.label}: height must be 28px`)
        assert.equal(item.top, anchor.top, `DPR=${dpr} ${item.label}: top must match <a> with 0px delta`)
        assert.equal(item.bottom, anchor.bottom, `DPR=${dpr} ${item.label}: bottom must match <a> with 0px delta`)
        assert.ok(Math.abs(item.textCenterY - anchor.textCenterY) <= 0.5, `DPR=${dpr} ${item.label}: text baseline center matches <a>`)
        assert.equal(item.boxSizing, 'border-box')
        assert.equal(item.computedHeight, '28px')
        assert.equal(item.lineHeight, '18px')
        assert.equal(item.whiteSpace, 'nowrap')
        assert.equal(item.flex, '0 0 auto')
        assert.equal(item.borderTopWidth, '1px')
        assert.equal(item.borderBottomWidth, '1px')
        assert.equal(item.borderTopColor, anchor.borderTopColor)
        assert.notEqual(item.borderTopColor, 'rgba(0, 0, 0, 0)')
        assert.equal(item.color, anchor.color)
        assert.equal(item.textDecorationLine, 'none')
      }

      // Wrapped narrow toolbar: every action pill stays 28px tall and aligns 0px within its wrapped flex row
      const rowsByTop = new Map()
      for (const item of metrics.narrow) {
        assert.equal(item.height, 28, `DPR=${dpr} narrow ${item.label}: height stays 28px without internal text wrap`)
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
        assert.equal(item.height, 28)
        assert.equal(item.top, metrics.dir[0].top)
        assert.equal(item.bottom, metrics.dir[0].bottom)
      }
      assert.ok(metrics.dirRowHeight >= 30, 'directory entry row preserves >=30px min-height')
      assert.equal(metrics.shortTrailHeight, 28, 'single-line breadcrumb button stays 28px')
      assert.ok(metrics.longTrailHeight > 28 && metrics.longTrailFitsHeader, 'long breadcrumb path wraps inside header without overflow')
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
    assert.equal(anchorHover.height, 28)
    assert.equal(buttonHover.height, 28)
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
    assert.equal(await evalJs("document.querySelector('iframe').getAttribute('sandbox')"), 'allow-scripts allow-forms')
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

test('headless Chromium HTML preview: interactive onclick, addEventListener, form submit, CSS1Compat, zero double scrollbar, and strict sandbox + CSP isolation', { skip: !CHROME_PATH }, async t => {
  const { ui } = buildPreviewActionTrees()
  const css = extractPreviewCss(stylesSource)
  let secretHits = 0
  let formHits = 0
  let pageBody = ''

  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/secret')) {
      secretHits += 1
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      }).end(JSON.stringify({ secret: 'leaked' }))
      return
    }
    if (req.url?.startsWith('/form-hit')) {
      formHits += 1
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('form-received')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(pageBody)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const previewHtmlSource = `\uFEFF<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline'; connect-src *; form-action *">
  <style>
    body { margin: 0; padding: 12px; font-family: sans-serif; }
    .tall-spacer { height: 1800px; background: linear-gradient(#222, #444); }
    button { height: 32px; padding: 0 12px; margin-right: 8px; }
  </style>
</head>
<body>
  <div id="controls">
    <button id="btn-onclick" type="button" onclick="document.getElementById('onclick-out').textContent = 'onclick-ok'">Inline Click</button>
    <button id="btn-listener" type="button">Listener Click</button>
    <form id="demo-form">
      <input id="demo-input" name="topic" value="sidebar-html" />
      <button id="btn-submit" type="submit">Submit Form</button>
    </form>
    <form id="post-form" method="POST" action="${baseUrl}/form-hit">
      <input name="exfil" value="blocked" />
      <button id="btn-post-submit" type="submit">POST External</button>
    </form>
  </div>
  <output id="onclick-out">idle</output>
  <output id="listener-out">idle</output>
  <output id="form-out">idle</output>
  <output id="post-form-out">idle</output>
  <div class="tall-spacer">Tall scrollable body</div>
  <script>
    window.__probe = { cspBlocked: [] }
    document.addEventListener('securitypolicyviolation', e => {
      window.__probe.cspBlocked.push(e.effectiveDirective + ':' + e.violatedDirective)
    })
    document.getElementById('btn-listener').addEventListener('click', () => {
      document.getElementById('listener-out').textContent = 'listener-ok'
    })
    document.getElementById('demo-form').addEventListener('submit', e => {
      e.preventDefault()
      document.getElementById('form-out').textContent = 'form-ok:' + new FormData(e.target).get('topic')
    })
    document.getElementById('post-form').addEventListener('submit', () => {
      document.getElementById('post-form-out').textContent = 'post-submit-fired'
    })
    window.__runSecurityChecks = async (secretUrl) => {
      const report = {
        compatMode: document.compatMode,
        origin: window.origin,
        parentDocError: null,
        localStorageError: null,
        fetchError: null,
      }
      try {
        void window.parent.document.body
        report.parentDocError = 'ALLOWED'
      } catch (err) {
        report.parentDocError = err?.name || String(err)
      }
      try {
        void window.localStorage.getItem('dsh_secret')
        report.localStorageError = 'ALLOWED'
      } catch (err) {
        report.localStorageError = err?.name || String(err)
      }
      try {
        await fetch(secretUrl)
        report.fetchError = 'ALLOWED'
      } catch (err) {
        report.fetchError = err?.name || String(err)
      }
      await new Promise(resolve => setTimeout(resolve, 0))
      report.cspBlocked = [...window.__probe.cspBlocked]
      return report
    }
    window.addEventListener('message', async event => {
      const { id, cmd, payload } = event.data || {}
      if (!id) return
      if (cmd === 'rect') {
        const r = document.querySelector(payload).getBoundingClientRect()
        parent.postMessage({ id, value: { x: r.left + r.width / 2, y: r.top + r.height / 2 } }, '*')
      } else if (cmd === 'state') {
        parent.postMessage({
          id,
          value: {
            clientHeight: document.documentElement.clientHeight,
            scrollHeight: document.documentElement.scrollHeight,
            onclick: document.getElementById('onclick-out').textContent,
            listener: document.getElementById('listener-out').textContent,
            form: document.getElementById('form-out').textContent,
            postForm: document.getElementById('post-form-out').textContent,
          },
        }, '*')
      } else if (cmd === 'security') {
        parent.postMessage({ id, value: await window.__runSecurityChecks(payload) }, '*')
      }
    })
    parent.postMessage({ type: 'iframe-ready' }, '*')
  </script>
</body>
</html>`

  let previewVdom
  {
    const states = [previewHtmlSource, '', false, null, false]
    let idx = 0
    const htmlScope = {
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      React: { Fragment: Symbol('Fragment') },
      useState: initial => [idx < states.length ? states[idx++] : initial, () => {}],
      useEffect: () => {},
      workspaceFileUrl: (file, action) => `/api/kode/fs/${action}?path=${encodeURIComponent(file.path)}`,
      openConversationPreview: () => {},
      previewReferenceAction: () => () => {},
      previewMediaTrigger: () => ({}),
      Failure: ({ text }) => ({ type: 'div', props: { role: 'alert' }, children: [text] }),
      attachmentKind: () => 'file',
      conversationMediaSource: file => `/api/kode/fs/media?path=${encodeURIComponent(file.path)}`,
      transport: null,
      navigator: { clipboard: { writeText: async () => {} } },
      window: { kodeDesktop: {}, kodeHost: { version: 1 } },
      kodeT: text => text,
      useMarkdownDelegate: () => ({}),
    }
    const htmlUi = runInNewContext([
      section('  function ConversationFilePreview', '  function InlineFileChat'),
      '({ ConversationFilePreview })',
    ].join('\n'), htmlScope)
    previewVdom = htmlUi.ConversationFilePreview({
      file: { path: '/workspace/demo/interactive.html', sessionId: 's-1', host: 'local' },
    })
  }

  const iframeNode = findNode(previewVdom, node => node.type === 'iframe')
  assert.ok(iframeNode, 'renders iframe for .html file')
  assert.equal(iframeNode.props.sandbox, 'allow-scripts allow-forms')
  assert.equal(iframeNode.props.srcDoc, ui.buildSandboxedHtmlPreviewDoc(previewHtmlSource))

  pageBody = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; background: #141518; color: #eef0f2; font-family: sans-serif; }
  #sidebar-pane { width: 520px; height: 480px; overflow: hidden; }
  ${css}
</style>
<script>
  localStorage.setItem('dsh_secret', 'super-secret-token')
  window.__iframeReady = false
  window.__iframeMessageOrigin = null
  window.__rpcSeq = 1
  window.__rpcPending = new Map()
  window.addEventListener('message', event => {
    const iframe = document.querySelector('.kode-file-preview iframe')
    if (!iframe || event.source !== iframe.contentWindow) return
    window.__iframeMessageOrigin = event.origin
    if (event.data?.type === 'iframe-ready') {
      window.__iframeReady = true
      return
    }
    const done = window.__rpcPending.get(event.data?.id)
    if (done) {
      window.__rpcPending.delete(event.data.id)
      done(event.data.value)
    }
  })
  window.__askIframe = (cmd, payload) => new Promise((resolve, reject) => {
    const iframe = document.querySelector('.kode-file-preview iframe')
    const id = window.__rpcSeq++
    const timer = setTimeout(() => {
      window.__rpcPending.delete(id)
      reject(new Error('iframe rpc timeout: ' + cmd))
    }, 3000)
    window.__rpcPending.set(id, value => {
      clearTimeout(timer)
      resolve(value)
    })
    iframe.contentWindow.postMessage({ id, cmd, payload }, '*')
  })
</script>
</head>
<body>
  <div id="parent-secret" data-secret="classified" hidden>classified</div>
  <div id="sidebar-pane">${renderVdomToHtml(previewVdom)}</div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-preview-html-chrome-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(res => res.json())
    const pageTarget = targets.find(target => target.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
    const pending = new Map()
    const cdpViolations = []
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.text) {
        cdpViolations.push(msg.params.entry.text)
      }
      if (msg.method === 'Audits.issueAdded') {
        const directive = msg.params?.issue?.details?.contentSecurityPolicyIssueDetails?.violatedDirective
        if (directive) cdpViolations.push(directive)
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Log.enable')
    await cdp('Audits.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 720, deviceScaleFactor: 1, mobile: false })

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
    await cdp('Page.navigate', { url: baseUrl + '/' })
    await loaded

    const evalParent = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    for (let i = 0; i < 100; i++) {
      if (await evalParent('window.__iframeReady === true')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(await evalParent('window.__iframeReady'), true, 'sandboxed srcdoc iframe executed inline script')
    assert.equal(await evalParent('window.__iframeMessageOrigin'), 'null', 'parent observes opaque null origin from sandboxed iframe')

    // 1) Verify flex layout eliminates double scrollbar while iframe scrolls internally
    const layout = await evalParent(`(() => {
      const preview = document.querySelector('.kode-file-preview')
      const header = preview.querySelector('.kode-preview-header')
      const iframe = preview.querySelector('iframe')
      const pr = preview.getBoundingClientRect()
      const hr = header.getBoundingClientRect()
      const ir = iframe.getBoundingClientRect()
      const cs = getComputedStyle(preview)
      const ics = getComputedStyle(iframe)
      return {
        previewDisplay: cs.display,
        previewFlexDirection: cs.flexDirection,
        previewClientHeight: preview.clientHeight,
        previewScrollHeight: preview.scrollHeight,
        iframeWidth: ir.width,
        iframeHeight: ir.height,
        headerBottom: hr.bottom,
        iframeTop: ir.top,
        iframeBottom: ir.bottom,
        previewBottom: pr.bottom,
        iframeBorderTopWidth: ics.borderTopWidth,
        sandboxAttr: iframe.getAttribute('sandbox'),
      }
    })()`)

    assert.equal(layout.previewDisplay, 'flex')
    assert.equal(layout.previewFlexDirection, 'column')
    assert.equal(layout.previewScrollHeight, layout.previewClientHeight, 'outer .kode-file-preview has zero vertical overflow (no double scrollbar)')
    assert.ok(layout.iframeHeight > 300, `iframe fills remaining height (${layout.iframeHeight}px)`)
    assert.ok(layout.iframeBottom <= layout.previewBottom, 'iframe stays inside .kode-file-preview padding box')
    assert.equal(layout.iframeBorderTopWidth, '0px')
    assert.equal(layout.sandboxAttr, 'allow-scripts allow-forms')

    const initialState = await evalParent(`window.__askIframe('state')`)
    assert.ok(initialState.scrollHeight > initialState.clientHeight + 1000, 'tall HTML content scrolls inside the iframe itself')

    // 2) Dispatch real mouse clicks inside the iframe for onclick, addEventListener, and form submit
    const iframeOffset = await evalParent(`(() => {
      const r = document.querySelector('.kode-file-preview iframe').getBoundingClientRect()
      return { x: r.left, y: r.top }
    })()`)
    // Allow compositor hit-test regions for the cross-origin sandboxed iframe to commit
    await evalParent('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')

    const clickInIframe = async selector => {
      const pt = await evalParent(`window.__askIframe('rect', ${JSON.stringify(selector)})`)
      const x = iframeOffset.x + pt.x
      const y = iframeOffset.y + pt.y
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    }

    await clickInIframe('#btn-onclick')
    await clickInIframe('#btn-listener')
    await clickInIframe('#btn-submit')
    await clickInIframe('#btn-post-submit')

    let afterClickState
    for (let i = 0; i < 30; i++) {
      afterClickState = await evalParent(`window.__askIframe('state')`)
      if (afterClickState.onclick === 'onclick-ok' && afterClickState.listener === 'listener-ok'
        && afterClickState.form === 'form-ok:sidebar-html' && afterClickState.postForm === 'post-submit-fired') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.deepEqual(
      {
        onclick: afterClickState.onclick,
        listener: afterClickState.listener,
        form: afterClickState.form,
        postForm: afterClickState.postForm,
      },
      {
        onclick: 'onclick-ok',
        listener: 'listener-ok',
        form: 'form-ok:sidebar-html',
        postForm: 'post-submit-fired',
      },
    )

    // 3) Verify CSS1Compat, opaque origin ('null'), SecurityError on parent.document & localStorage, and CSP block on fetch + external form POST
    await new Promise(resolve => setTimeout(resolve, 60))
    const security = await evalParent(`window.__askIframe('security', ${JSON.stringify(baseUrl + '/api/secret')})`)
    assert.equal(security.compatMode, 'CSS1Compat')
    assert.equal(security.origin, 'null')
    assert.equal(security.parentDocError, 'SecurityError')
    assert.equal(security.localStorageError, 'SecurityError')
    assert.equal(security.fetchError, 'TypeError')
    assert.ok(security.cspBlocked.some(item => item.startsWith('connect-src:')), `CSP reported connect-src violation: ${JSON.stringify(security.cspBlocked)}`)
    assert.ok(
      security.cspBlocked.some(item => item.startsWith('form-action:'))
        || cdpViolations.some(item => item.includes('form-action')),
      `CSP reported form-action block: dom=${JSON.stringify(security.cspBlocked)} cdp=${JSON.stringify(cdpViolations)}`,
    )
    assert.equal(secretHits, 0, 'CSP blocked fetch before any HTTP request reached /api/secret')
    assert.equal(formHits, 0, 'CSP form-action none blocked form POST before any HTTP request reached /form-hit')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
