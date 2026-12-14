import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { previewSessionLineage, registerWorkspacePreviewApi } from '../src/attachment-preview-api.js'

const source = await readAgentClientSource()
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')

test('assistant file chips open cross-workspace DockKit tabs and load JavaScript, HTML and PNG over HTTP', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-preview-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home'), project = join(root, 'project'), child = join(root, 'child-project')
  await Promise.all([mkdir(home), mkdir(project), mkdir(child)])
  const fixtures = [
    ['tests.js', project, 'export const ok = true'],
    ['talk.html', child, '<h1>Code review</h1>'],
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
    fetchHost, AbortController, TextDecoder, URLSearchParams, kodeT: text => text,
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
    for (const effect of effects) effect()
    effects = null
    if (name.endsWith('.png')) {
      const image = first.children.at(-1)
      assert.equal(image.type, 'img')
      const response = await fetchHost(image.props.src, {}, 'local')
      assert.equal(response.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected)
      assert.equal((await fetch(origin + image.props.src, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
    } else {
      for (let i = 0; hookSlots[0] === null && !hookSlots[1] && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
      cursor = 0
      const body = Preview(props).children.at(-1)
      assert.equal(body.type, name.endsWith('.html') ? 'iframe' : 'pre')
      if (body.type === 'iframe') {
        assert.equal(body.props.sandbox, '')
        assert.ok(body.props.srcDoc.endsWith(expected))
      } else assert.equal(body.children[0], expected)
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
