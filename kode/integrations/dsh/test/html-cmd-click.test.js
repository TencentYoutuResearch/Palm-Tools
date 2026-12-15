import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const localFileLinksSource = readFileSync(new URL('../packages/chat/local-file-links.js', import.meta.url), 'utf8').trimEnd()

function cmdClickEvent(overrides = {}) {
  return {
    button: 0,
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    ...overrides,
  }
}

function normalClickEvent(overrides = {}) {
  return cmdClickEvent({ metaKey: false, ...overrides })
}

/** Build an isolated runtime containing html-external-open + media-references + shared preview slices. */
function createHtmlClickHarness({ host = 'local', fetchImpl } = {}) {
  const captureListeners = []
  const bubbleListeners = []
  const document = {
    baseURI: 'http://localhost:3000/',
    addEventListener(type, fn, capture) {
      if (type !== 'click') return
      ;(capture ? captureListeners : bubbleListeners).push(fn)
    },
    removeEventListener(type, fn, capture) {
      if (type !== 'click') return
      const list = capture ? captureListeners : bubbleListeners
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
  }
  const fetchCalls = []
  const openedPreviews = []
  let currentHost = host
  let currentSharedTarget = null

  const transport = {
    get current() { return currentHost },
    path: url => url,
    fetch: async (url, options, targetHost) => {
      fetchCalls.push({ url, options, host: targetHost })
      if (fetchImpl) return fetchImpl(url, options, targetHost)
      return { ok: true, status: 200, json: async () => ({ ok: true, path: JSON.parse(options.body).path }) }
    },
  }

  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const helperStart = source.indexOf('function localMarkdownFileLinks(')
  const helperEnd = source.indexOf('  function NativeMediaReference(', helperStart)
  const mediaStart = source.indexOf('  function NativeMediaReference(')
  const mediaEnd = source.indexOf('  function registerMediaMenus(', mediaStart)
  const dirStart = source.indexOf('  function formatPreviewSize(')
  const dirEnd = source.indexOf('  function ConversationFilePreview(', dirStart)
  const inlineStart = source.indexOf('  function InlineFileChat(')
  const inlineEnd = source.indexOf('  let devicesSnapshot', inlineStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'localMarkdownFileLinks + html-external-open slice')
  assert.ok(mediaStart >= 0 && mediaEnd > mediaStart, 'media-references slice')
  assert.ok(dirStart >= 0 && dirEnd > dirStart, 'ConversationDirectoryPreview slice')
  assert.ok(inlineStart >= 0 && inlineEnd > inlineStart, 'InlineFileChat slice')

  let probedRefs = new Map()
  let dirStates = [false, null, false]
  let dirCursor = 0
  let delegateValue = {}
  const probeCalls = []

  const scope = {
    document,
    window: {},
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    Intl: { NumberFormat: function (_, options) { return new Intl.NumberFormat('en-US', options) } },
    h,
    React: { Fragment: 'fragment', useCallback: fn => fn },
    Toast: 'Toast',
    IconWarningOutlineRegular: 'IconWarning',
    IconFolderCloseRegular: 'IconFolder',
    ReferenceChip: 'ReferenceChip',
    UserTextRun: 'UserTextRun',
    MarkdownDelegateProvider: 'MarkdownDelegateProvider',
    MarkdownText: 'MarkdownText',
    Failure: 'Failure',
    markdownLabels: { footnotes: '脚注' },
    kodeT: (text, vars) => vars ? text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '') : text,
    transport,
    fetchHost: (url, options, targetHost) => transport.fetch(url, options, targetHost),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect() {},
    useRef: initial => ({ current: initial }),
    useState: initial => {
      const idx = dirCursor++
      if (!(idx in dirStates)) dirStates[idx] = initial
      return [dirStates[idx], value => { dirStates[idx] = value }]
    },
    useSyncExternalStore: (_sub, snap) => snap(),
    useMarkdownDelegate: () => delegateValue,
    useBotsData: () => ({ bots: [] }),
    useLinkedSessions: () => [],
    avatarContext: {
      get: () => undefined,
      sessions: { list: { getSnapshot: () => ({ byId: { s1: { cwd: '/workspace/app' } } }) } },
    },
    sharedStore: { subscribe: () => () => {}, getSnapshot: () => currentSharedTarget },
    SharedConversation: 'SharedConversation',
    previewReferenceAction: () => undefined,
    previewMediaTrigger: () => ({}),
    conversationMediaSource: file => `/api/kode/fs/media?path=${encodeURIComponent(file.path)}`,
    workspaceFileUrl: (file, action) => `/api/kode/fs/${action}?path=${encodeURIComponent(file.path)}`,
    openConversationPreview: file => openedPreviews.push(file),
    attachmentKind: name => {
      const ext = String(name).split('.').pop()?.toLowerCase()
      if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image'
      if (['mp4', 'mov', 'webm'].includes(ext)) return 'video'
      return 'file'
    },
    useMediaReferences: () => probedRefs,
  }

  // Extract RemoteMediaMarkdown + AssistantMediaReferences without overwriting our mock useMediaReferences
  const beforeUseMedia = source.slice(mediaStart, source.indexOf('  function useMediaReferences(', mediaStart))
  const afterUseMedia = source.slice(source.indexOf('  function RemoteMediaMarkdown(', mediaStart), mediaEnd)
  const bundle = [
    source.slice(helperStart, helperEnd),
    beforeUseMedia,
    afterUseMedia,
    source.slice(dirStart, dirEnd),
    source.slice(inlineStart, inlineEnd),
    `probeMediaReference = async file => {
      probeCalls.push(file)
      if (file.path === 'src/app.ts') return null
      return { kind: 'file', absolutePath: workspaceReferencePath('/workspace/app', file.path) }
    }`,
    `Object.assign(globalThis, {
      localMarkdownFileLinks, isPrimaryCmdClick, installCmdClickTracker, getActiveClickEvent,
      withActiveClickEvent, normalizeLocalHtmlPath, isLocalHtmlTarget, externalOpenNoticeStore,
      ExternalOpenNotice, openLocalHtmlExternally, maybeOpenLocalHtmlExternally,
      NativeFileReference, RemoteMediaMarkdown, AssistantMediaReferences,
      ConversationDirectoryPreview, InlineFileChat, workspaceReferencePath,
    })`,
  ].join('\n')
  scope.probeCalls = probeCalls

  vm.runInNewContext(bundle, scope)

  const dispatchClick = (event, invoke, { stopPropagation = false } = {}) => {
    for (const fn of [...captureListeners]) fn(event)
    let result
    try { result = invoke(event) } finally {
      if (!stopPropagation) {
        for (const fn of [...bubbleListeners]) fn(event)
      }
    }
    return result
  }

  return {
    scope,
    captureListeners,
    bubbleListeners,
    fetchCalls,
    openedPreviews,
    probeCalls,
    dispatchClick,
    setHost(next) { currentHost = next },
    setSharedTarget(next) { currentSharedTarget = next },
    setProbedRefs(map) { probedRefs = map },
    setDelegate(next) { delegateValue = next },
    setDirListing(listing) { dirStates = [false, listing, false]; dirCursor = 0 },
    resetDirCursor() { dirCursor = 0 },
  }
}

test('isPrimaryCmdClick matches only unmodified primary-button Cmd+Click', () => {
  const { scope } = createHtmlClickHarness()
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent()), true)
  assert.equal(scope.isPrimaryCmdClick(normalClickEvent()), false)
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent({ button: 1 })), false)
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent({ button: 2 })), false)
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent({ ctrlKey: true })), false)
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent({ altKey: true })), false)
  assert.equal(scope.isPrimaryCmdClick(cmdClickEvent({ shiftKey: true })), false)
  assert.equal(scope.isPrimaryCmdClick(normalClickEvent({ ctrlKey: true })), false)
  assert.equal(scope.isPrimaryCmdClick(null), false)
  assert.equal(scope.normalizeLocalHtmlPath('file:///C:/work/report.html'), 'C:/work/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('/C:/work/report.html#top'), 'C:/work/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('~/reports/demo.htm'), '~/reports/demo.htm')
})

test('capture-phase click tracker exposes activeClickEvent synchronously and cleans up on bubble, stopPropagation, and unload', async () => {
  const { scope, captureListeners, bubbleListeners, dispatchClick } = createHtmlClickHarness()
  const disposers = []
  scope.installCmdClickTracker({ effect: fn => disposers.push(fn()) })
  scope.installCmdClickTracker({ effect: fn => disposers.push(fn()) })
  assert.equal(captureListeners.length, 1, 'capture listener is installed once')
  assert.equal(bubbleListeners.length, 1, 'bubble listener is installed once')

  const ev1 = cmdClickEvent()
  let observedDuringDispatch = null
  dispatchClick(ev1, () => { observedDuringDispatch = scope.getActiveClickEvent() })
  assert.equal(observedDuringDispatch, ev1)
  assert.equal(scope.getActiveClickEvent(), null, 'cleared synchronously after bubble phase')

  const ev2 = cmdClickEvent()
  dispatchClick(ev2, () => { observedDuringDispatch = scope.getActiveClickEvent() }, { stopPropagation: true })
  assert.equal(observedDuringDispatch, ev2)
  await Promise.resolve()
  assert.equal(scope.getActiveClickEvent(), null, 'cleared by microtask when propagation stops')

  // Rapid consecutive clicks must not clear the newer event when the earlier microtask drains.
  const ev3 = cmdClickEvent()
  const ev4 = cmdClickEvent()
  captureListeners[0](ev3)
  captureListeners[0](ev4)
  assert.equal(scope.getActiveClickEvent(), ev4)
  await Promise.resolve()
  assert.equal(scope.getActiveClickEvent(), null)

  for (const dispose of disposers) dispose()
  assert.equal(captureListeners.length, 0, 'capture listener removed on unload')
  assert.equal(bubbleListeners.length, 0, 'bubble listener removed on unload')
})

test('normalizeLocalHtmlPath and isLocalHtmlTarget classify local HTML vs non-HTML and remote targets accurately', () => {
  const { scope } = createHtmlClickHarness()
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html'), '/workspace/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/INDEX.HTM'), '/workspace/INDEX.HTM')
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html#summary'), '/workspace/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html?tab=1#top'), '/workspace/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html:12:4'), '/workspace/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html#L10-L20'), '/workspace/report.html')
  assert.equal(scope.normalizeLocalHtmlPath('file:///workspace/my%20report.html?v=2#sec'), '/workspace/my report.html')
  assert.equal(scope.normalizeLocalHtmlPath('file://localhost/workspace/a.htm'), '/workspace/a.htm')
  assert.equal(scope.normalizeLocalHtmlPath('dist/report.html'), 'dist/report.html')

  assert.equal(scope.normalizeLocalHtmlPath('file://remote-host/workspace/a.html'), null)
  assert.equal(scope.normalizeLocalHtmlPath('https://example.com/a.html'), null)
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/readme.md'), null)
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/report.html.bak'), null)
  assert.equal(scope.normalizeLocalHtmlPath('/workspace/dir.html/'), null)

  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/a.html', host: 'local', sessionId: 's1' }), true)
  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/a.htm', sessionId: 's1' }), true)
  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/a.html', host: 'ssh:build', sessionId: 's1' }), false)
  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/a.html', node: { device_id: 'd1' }, sessionId: 's1' }), false)
  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/a.html', device: 'd1', sessionId: 's1' }), false)
  assert.equal(scope.isLocalHtmlTarget({ path: '/workspace/dir.html', kind: 'directory', host: 'local' }), false)
})

test('openLocalHtmlExternally posts to /api/kode/fs/open-external and surfaces HTTP/network errors via ExternalOpenNotice', async () => {
  const { scope, fetchCalls } = createHtmlClickHarness()
  const ok = await scope.openLocalHtmlExternally({ path: '/workspace/report.html#sec', sessionId: 'sess-1', host: 'local' })
  assert.equal(ok, true)
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, '/api/kode/fs/open-external')
  assert.equal(fetchCalls[0].host, 'local')
  assert.equal(fetchCalls[0].options.method, 'POST')
  assert.equal(fetchCalls[0].options.credentials, 'same-origin')
  assert.equal(fetchCalls[0].options.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { path: '/workspace/report.html', session_id: 'sess-1' })
  assert.equal(scope.ExternalOpenNotice(), null)

  // API JSON error response -> Toast displayed
  const failedJson = await scope.openLocalHtmlExternally(
    { path: '/workspace/report.html', sessionId: 'sess-1', host: 'local' },
    { fetchHost: async () => ({ ok: false, status: 415, json: async () => ({ error: '仅支持打开本地 HTML 文件。' }) }) },
  )
  assert.equal(failedJson, false)
  const toast = scope.ExternalOpenNotice()
  assert.equal(toast.type, 'Toast')
  assert.equal(toast.props.text, '仅支持打开本地 HTML 文件。')
  assert.equal(toast.props.icon.type, 'IconWarning')
  toast.props.onDone()
  assert.equal(scope.ExternalOpenNotice(), null)

  // HTTP failure without JSON body -> fallback message includes status code
  const notices = []
  const failedStatus = await scope.openLocalHtmlExternally(
    { path: '/workspace/report.html', sessionId: 'sess-1', host: 'local' },
    {
      fetchHost: async () => ({ ok: false, status: 403, json: async () => { throw new Error('not json') } }),
      notify: msg => notices.push(msg),
    },
  )
  assert.equal(failedStatus, false)
  assert.match(notices[0], /403/)

  // Network exception -> error message surfaced, never swallowed
  const failedNet = await scope.openLocalHtmlExternally(
    { path: '/workspace/report.html', sessionId: 'sess-1', host: 'local' },
    {
      fetchHost: async () => { throw new Error('ECONNREFUSED') },
      notify: msg => notices.push(msg),
    },
  )
  assert.equal(failedNet, false)
  assert.equal(notices[1], 'ECONNREFUSED')
})

test('AssistantMediaReferences intercepts Cmd+Click for local HTML openFile and fileMentions while preserving normal click and non-HTML/remote paths', () => {
  const h = createHtmlClickHarness()
  h.scope.installCmdClickTracker({ effect: () => {} })
  h.setProbedRefs(new Map([
    ['report.html', { host: 'local', sessionId: 's1', path: '/workspace/app/report.html', kind: 'file' }],
    ['notes.md', { host: 'local', sessionId: 's1', path: '/workspace/app/notes.md', kind: 'file' }],
  ]))
  const delegateOpened = []
  const deliverableOpened = []
  h.setDelegate({ openFile: (path, opts) => delegateOpened.push([path, opts]) })

  const renderAssistant = () => h.scope.AssistantMediaReferences({
    native: 'Assistant',
    sessionId: 's1',
    cwd: '/workspace/app',
    node: { data: { status: 'settled', blocks: [], finalNode: { seq: 1 } }, location: { turn: { status: 'closed' } } },
    useTurnData: () => ({ closing: { finalNode: { seq: 1 } } }),
    fileMentions: () => ({
      resolve: value => value === 'deliverable.htm'
        ? { title: 'deliverable.htm', label: 'deliverable.htm', open: () => deliverableOpened.push(value) }
        : undefined,
    }),
  })

  const tree = renderAssistant()
  const mentions = tree.children[0].props.fileMentions({}, () => ({}))

  // 1) Cmd+Click on probed HTML via MarkdownDelegateProvider.openFile -> external open
  h.dispatchClick(cmdClickEvent(), () => tree.props.openFile('report.html'))
  assert.equal(h.fetchCalls.length, 1)
  assert.deepEqual(JSON.parse(h.fetchCalls[0].options.body), { path: '/workspace/app/report.html', session_id: 's1' })
  assert.equal(h.openedPreviews.length, 0)

  // 2) Normal click on probed HTML -> static sidebar preview unchanged
  h.dispatchClick(normalClickEvent(), () => tree.props.openFile('report.html'))
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(h.openedPreviews.length, 1)
  assert.equal(h.openedPreviews[0].path, '/workspace/app/report.html')

  // 3) Cmd+Click on unprobed local HTML with hash -> external open, no delegate fallback
  h.dispatchClick(cmdClickEvent(), () => tree.props.openFile('out/page.htm#chart'))
  assert.equal(h.fetchCalls.length, 2)
  assert.deepEqual(JSON.parse(h.fetchCalls[1].options.body), { path: '/workspace/app/out/page.htm', session_id: 's1' })
  assert.equal(delegateOpened.length, 0)

  // 4) Cmd+Click on fileMentions probed HTML -> external open
  h.dispatchClick(cmdClickEvent(), () => mentions.resolve('report.html').open())
  assert.equal(h.fetchCalls.length, 3)
  assert.equal(h.openedPreviews.length, 1)

  // 5) Cmd+Click on deliverable fileMentions HTML (existing.open) -> external open; normal click -> existing.open
  h.dispatchClick(cmdClickEvent(), () => mentions.resolve('deliverable.htm').open())
  assert.equal(h.fetchCalls.length, 4)
  assert.deepEqual(JSON.parse(h.fetchCalls[3].options.body), { path: '/workspace/app/deliverable.htm', session_id: 's1' })
  assert.equal(deliverableOpened.length, 0)
  h.dispatchClick(normalClickEvent(), () => mentions.resolve('deliverable.htm').open())
  assert.deepEqual(deliverableOpened, ['deliverable.htm'])

  // 6) Cmd+Click on non-HTML (.md) -> stays in preview
  h.dispatchClick(cmdClickEvent(), () => tree.props.openFile('notes.md'))
  assert.equal(h.fetchCalls.length, 4)
  assert.equal(h.openedPreviews.length, 2)

  // 7) Cmd+Click on remote SSH host -> never calls local open-external
  h.setHost('ssh:build')
  h.setProbedRefs(new Map([['report.html', { host: 'ssh:build', sessionId: 's1', path: '/srv/report.html', kind: 'file' }]]))
  const sshTree = renderAssistant()
  h.dispatchClick(cmdClickEvent(), () => sshTree.props.openFile('report.html'))
  assert.equal(h.fetchCalls.length, 4)
  assert.equal(h.openedPreviews.length, 3)
})

test('InlineFileChat.openFile captures Cmd+Click before async probing and keeps normal preview behavior intact', async () => {
  const h = createHtmlClickHarness()
  h.scope.installCmdClickTracker({ effect: () => {} })
  const fallbackOpened = []
  const chat = h.scope.InlineFileChat({
    native: 'NativeChat',
    sessionId: 's1',
    openFile: (path, options) => fallbackOpened.push({ path, options }),
  })

  // Cmd+Click on file:/// local HTML -> intercepts synchronously before probeMediaReference
  await h.dispatchClick(cmdClickEvent(), () => chat.props.openFile('file:///workspace/app/report.html#top'))
  assert.equal(h.fetchCalls.length, 1)
  assert.deepEqual(JSON.parse(h.fetchCalls[0].options.body), { path: '/workspace/app/report.html', session_id: 's1' })
  assert.equal(h.probeCalls.length, 0, 'does not wait for probeMediaReference on local HTML Cmd+Click')
  assert.equal(h.openedPreviews.length, 0)
  assert.equal(fallbackOpened.length, 0)

  // Cmd+Click on relative HTML with line suffix -> intercepts and resolves against session cwd
  await h.dispatchClick(cmdClickEvent(), () => chat.props.openFile('dist/preview.htm:24'))
  assert.equal(h.fetchCalls.length, 2)
  assert.deepEqual(JSON.parse(h.fetchCalls[1].options.body), { path: '/workspace/app/dist/preview.htm', session_id: 's1' })
  assert.equal(fallbackOpened.length, 0)

  // Normal click on local HTML -> probes and opens static sidebar preview unchanged
  await h.dispatchClick(normalClickEvent(), () => chat.props.openFile('report.html'))
  assert.equal(h.fetchCalls.length, 2)
  assert.equal(h.probeCalls.length, 1)
  assert.equal(h.openedPreviews.length, 1)
  assert.equal(h.openedPreviews[0].path, '/workspace/app/report.html')

  // Cmd+Click on non-HTML file -> falls through to native openFile unchanged
  await h.dispatchClick(cmdClickEvent(), () => chat.props.openFile('src/app.ts'))
  assert.equal(h.fetchCalls.length, 2)
  assert.equal(fallbackOpened.length, 1)
  assert.equal(fallbackOpened[0].path, 'src/app.ts')

  // Cmd+Click on remote SSH shared target -> never opens locally
  h.setSharedTarget({ host: 'ssh:build', session: { id: 'remote-1', cwd: '/srv/app', title: 'Remote' } })
  const sharedTree = h.scope.InlineFileChat({ native: 'NativeChat', sessionId: 's1', openFile: () => {} })
  await h.dispatchClick(cmdClickEvent(), () => sharedTree.props.openFile('report.html'))
  assert.equal(h.fetchCalls.length, 2)
  assert.equal(h.openedPreviews.length, 2)
})

test('ConversationDirectoryPreview intercepts Cmd+Click only for local HTML files', () => {
  const h = createHtmlClickHarness()
  h.setDirListing({
    atRoot: true,
    entries: [
      { name: 'report.html', kind: 'file', size: 120 },
      { name: 'notes.md', kind: 'file', size: 64 },
      { name: 'site.html', kind: 'directory' },
    ],
  })
  const navigated = []
  const view = h.scope.ConversationDirectoryPreview({
    file: { path: '/workspace/app', sessionId: 's1', host: 'local', navigate: child => navigated.push(child) },
  })
  const buttons = view.children.find(node => node?.type === 'ul').children.map(li => li.children[0])
  const buttonFor = name => buttons.find(btn => btn.props.title === name)

  // Cmd+Click on local report.html -> external open, does NOT navigate
  buttonFor('report.html').props.onClick(cmdClickEvent())
  assert.equal(h.fetchCalls.length, 1)
  assert.deepEqual(JSON.parse(h.fetchCalls[0].options.body), { path: '/workspace/app/report.html', session_id: 's1' })
  assert.equal(navigated.length, 0)

  // Normal click on local report.html -> navigates to static preview
  buttonFor('report.html').props.onClick(normalClickEvent())
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(navigated.length, 1)
  assert.equal(navigated[0].path, '/workspace/app/report.html')

  // Cmd+Click on notes.md or directory named site.html -> navigates normally
  buttonFor('notes.md').props.onClick(cmdClickEvent())
  buttonFor('site.html').props.onClick(cmdClickEvent())
  assert.equal(h.fetchCalls.length, 1)
  assert.deepEqual(navigated.slice(1).map(item => item.path), ['/workspace/app/notes.md', '/workspace/app/site.html'])

  // Remote device directory preview -> Cmd+Click on report.html stays in preview
  h.resetDirCursor()
  const remoteView = h.scope.ConversationDirectoryPreview({
    file: { path: '/srv/app', sessionId: 's1', node: { device_id: 'dev-1' }, navigate: child => navigated.push(child) },
  })
  const remoteBtn = remoteView.children.find(node => node?.type === 'ul').children
    .map(li => li.children[0]).find(btn => btn.props.title === 'report.html')
  remoteBtn.props.onClick(cmdClickEvent())
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(navigated.at(-1).path, '/srv/app/report.html')
})

test('RemoteMediaMarkdown reuses localMarkdownFileLinks for file:// normalization and routes Cmd+Click locally only', () => {
  assert.ok(source.includes(localFileLinksSource), 'built agent-client embeds exact packages/chat/local-file-links.js source')
  const h = createHtmlClickHarness()
  h.scope.installCmdClickTracker({ effect: () => {} })
  const previews = []
  const file = { host: 'local', sessionId: 's1' }
  const htmlChild = { host: 'local', sessionId: 's1', path: '/workspace/app/report.html', kind: 'file' }
  h.setProbedRefs(new Map([['/workspace/app/report.html', htmlChild]]))

  const rawText = [
    'See [Report](file:///workspace/app/report.html) and [Ref][1]',
    '',
    '[1]: file:///workspace/app/index.htm',
    '',
    '```md',
    '[Example](file:///workspace/app/code.html)',
    '```',
  ].join('\n')

  const tree = h.scope.RemoteMediaMarkdown({
    text: rawText,
    file,
    preview: item => previews.push(item),
  })
  // DSH invokes this delegate for web links with a URL and no file path.
  assert.equal(tree.props.getTriggerProps({ url: 'https://example.com/report' }), undefined)
  assert.equal(tree.props.getTriggerProps(), undefined)
  const markdownNode = tree.children[0]
  assert.equal(markdownNode.type, 'MarkdownText')
  assert.match(markdownNode.props.text, /\[Report\]\(\/workspace\/app\/report\.html\)/)
  assert.match(markdownNode.props.text, /\[1\]: \/workspace\/app\/index\.htm/)
  assert.match(markdownNode.props.text, /\[Example\]\(file:\/\/\/workspace\/app\/code\.html\)/, 'fenced code stays untouched')

  // Normal click via MarkdownDelegateProvider.openFile -> static preview
  h.dispatchClick(normalClickEvent(), () => tree.props.openFile('/workspace/app/report.html'))
  assert.equal(previews.length, 1)
  assert.equal(h.fetchCalls.length, 0)

  // Cmd+Click via MarkdownDelegateProvider.openFile -> external open
  h.dispatchClick(cmdClickEvent(), () => tree.props.openFile('/workspace/app/report.html'))
  assert.equal(previews.length, 1)
  assert.equal(h.fetchCalls.length, 1)
  assert.deepEqual(JSON.parse(h.fetchCalls[0].options.body), { path: '/workspace/app/report.html', session_id: 's1' })

  // Cmd+Click via RemoteMediaMarkdown fileMentions.open -> external open
  h.dispatchClick(cmdClickEvent(), () => markdownNode.props.fileMentions.resolve('/workspace/app/report.html').open())
  assert.equal(previews.length, 1)
  assert.equal(h.fetchCalls.length, 2)

  // Cmd+Click on unprobed file:// converted reference link -> external open
  h.dispatchClick(cmdClickEvent(), () => tree.props.openFile('/workspace/app/index.htm'))
  assert.equal(previews.length, 1)
  assert.equal(h.fetchCalls.length, 3)
  assert.deepEqual(JSON.parse(h.fetchCalls[2].options.body), { path: '/workspace/app/index.htm', session_id: 's1' })

  // Remote device (file.node present) -> Cmd+Click never calls local open-external
  const remoteChild = { node: { device_id: 'dev-1' }, sessionId: 'rs1', path: '/remote/report.html', kind: 'file' }
  h.setProbedRefs(new Map([['/remote/report.html', remoteChild]]))
  const remoteTree = h.scope.RemoteMediaMarkdown({
    text: 'See [Remote](file:///remote/report.html)',
    file: { node: { device_id: 'dev-1' }, sessionId: 'rs1' },
    preview: item => previews.push(item),
  })
  assert.match(remoteTree.children[0].props.text, /\[Remote\]\(\/remote\/report\.html\)/)
  h.dispatchClick(cmdClickEvent(), () => remoteTree.props.openFile('/remote/report.html'))
  assert.equal(h.fetchCalls.length, 3)
  assert.equal(previews.length, 2)
  assert.equal(previews[1].path, '/remote/report.html')
})

test('conversation.user.text.node key=file (@file chip) routes Cmd+Click on local HTML externally without opening sidebarRight', () => {
  const captureListeners = []
  const bubbleListeners = []
  const fetchCalls = []
  const sidebarResourceCalls = []
  const overlays = []
  const disposers = []

  const previewPaths = []
  let resolvedReference = null
  let currentHost = 'local'
  const mockTransport = {
    get current() { return currentHost },
    path: url => url,
    subscribe: () => () => {},
    fetch: async (url, options, targetHost) => {
      fetchCalls.push({ url, options, host: targetHost })
      return { ok: true, status: 200, json: async () => ({ ok: true, path: JSON.parse(options.body).path }) }
    },
  }
  const nativeFileRef = props => ({ type: 'NativeFileRef', props })
  const fileSlotEntry = { options: { name: 'conversation.user.text.node', key: 'file' }, component: nativeFileRef }
  const slotMap = new Map([['conversation.user.text.node', [fileSlotEntry]]])
  const ctx = {
    provide() {},
    get(key) {
      if (key === 'sidebarRight') return { openTab: (_tab, { params }) => previewPaths.push(params.path) }
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes('kodeTransport')) {
        fn({ kodeTransport: mockTransport, effect: ctx.effect })
      }
    },
    locale: { register() {}, bind: () => key => key, subscribe: () => () => {}, getSnapshot: () => ({ revision: 0 }) },
    sessions: { list: { getSnapshot: () => ({ byId: { s1: { cwd: '/workspace/app' } } }), subscribe: () => () => {} } },
    slots: {
      entries: name => slotMap.get(name) ?? [],
      subscribe: () => () => {},
      inject: (_name, fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
      register: (options, component) => { overlays.push({ options, component }); return () => {} },
    },
  }

  let loaded
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState: v => [v === null && resolvedReference ? resolvedReference : typeof v === 'function' ? v() : v, () => {}],
    useEffect() {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, snap) => snap(),
  }
  const primitives = new Proxy({}, { get: (_t, key) => String(key) })
  const document = {
    hidden: false,
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
    addEventListener(type, fn, capture) {
      if (type === 'click') (capture ? captureListeners : bubbleListeners).push(fn)
    },
    removeEventListener(type, fn, capture) {
      if (type !== 'click') return
      const list = capture ? captureListeners : bubbleListeners
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
  }
  const scope = {
    window: {
      __ModuleLoader__: { load: entry => { loaded = entry } },
      addEventListener() {},
      removeEventListener() {},
    },
    document,
    fetch: async (url, options) => {
      fetchCalls.push({ url, options })
      return { ok: true, status: 200, json: async () => ({ ok: true, path: JSON.parse(options.body).path }) }
    },
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    CustomEvent: class CustomEvent {},
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
  }
  vm.runInNewContext(source, scope)
  const plugin = loaded.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: x => x } : primitives)
  plugin.apply(ctx)

  assert.equal(captureListeners.length, 1, 'apply(ctx) installs capture-phase click tracker')
  assert.ok(overlays.some(item => item.options.id === 'kode-external-open-notice'), 'apply(ctx) registers external open toast overlay')

  const fire = (event, fn) => {
    for (const listener of [...captureListeners]) listener(event)
    try { return fn() } finally {
      for (const listener of [...bubbleListeners]) listener(event)
    }
  }

  const renderFileChip = path => {
    const wrapped = fileSlotEntry.component({
      node: { data: { path, label: path } },
      raw: '@' + path,
      sessionId: 's1',
      interactive: true,
      usePathPresence: () => 'present',
      resolveFilePath: p => `/workspace/app/${p}`,
      openFile: p => sidebarResourceCalls.push(p),
    })
    // Simulate the local stat result that populated the chip on a previous render.
    resolvedReference = { sessionId: 's1', authored: path, info: { absolutePath: `/workspace/app/${path}`, kind: 'file' } }
    try { return wrapped.type(wrapped.props) } finally { resolvedReference = null }
  }

  const openExternalCalls = () => fetchCalls.filter(call => call.url === '/api/kode/fs/open-external')

  // Cmd+Click on @report.html -> opens externally, does NOT call openFile (sidebarRight.openResource)
  const htmlChip = renderFileChip('report.html')
  fire(cmdClickEvent(), () => htmlChip.props.onActivate())
  assert.equal(openExternalCalls().length, 1)
  assert.equal(openExternalCalls()[0].url, '/api/kode/fs/open-external')
  assert.equal(openExternalCalls()[0].host, 'local')
  assert.deepEqual(JSON.parse(openExternalCalls()[0].options.body), { path: '/workspace/app/report.html', session_id: 's1' })
  assert.equal(sidebarResourceCalls.length, 0)
  assert.equal(previewPaths.length, 0)

  // Normal click on @report.html -> opens the file preview
  fire(normalClickEvent(), () => htmlChip.props.onActivate())
  assert.equal(openExternalCalls().length, 1)
  assert.deepEqual(previewPaths, ['/workspace/app/report.html'])

  // Cmd+Click on non-HTML @README.md -> opens the file preview
  const mdChip = renderFileChip('README.md')
  fire(cmdClickEvent(), () => mdChip.props.onActivate())
  assert.equal(openExternalCalls().length, 1)
  assert.deepEqual(previewPaths, ['/workspace/app/report.html', '/workspace/app/README.md'])

  // Cmd+Click on @report.html while connected to remote SSH host -> keeps original sidebarRight.openResource behavior
  currentHost = 'ssh:build'
  const sshHtmlChip = renderFileChip('report.html')
  fire(cmdClickEvent(), () => sshHtmlChip.props.openFile('report.html'))
  assert.equal(openExternalCalls().length, 1)
  assert.deepEqual(sidebarResourceCalls, ['report.html'])

  for (const dispose of disposers) dispose()
  assert.equal(captureListeners.length, 0, 'capture-phase click listener cleaned up on dispose')
})
