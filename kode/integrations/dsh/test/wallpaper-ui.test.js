import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { installInterfacePreferences } from '../packages/transport/interface.js'

const appearanceSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
const modelSource = await readFile(new URL('../src/agent-client/agent-appearance-and-model.js', import.meta.url), 'utf8')
const botProfileSource = await readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
const stylesSource = await readFile(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')

const settle = () => new Promise(resolve => setImmediate(resolve))

function createHookRunner() {
  const states = [], refs = [], effects = [], callbacks = []
  let sIdx = 0, rIdx = 0, eIdx = 0, cIdx = 0
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = {
    useState(initial) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    },
    useRef(initial) {
      const idx = rIdx++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
    },
    useCallback(fn, deps) {
      const idx = cIdx++
      const prev = callbacks[idx]
      if (!prev || !sameDeps(prev.deps, deps)) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const ref = hooks.useRef(null)
      if (!ref.current) {
        ref.current = { subscribe, unsubscribe: subscribe(() => { ref.current.notified += 1 }), notified: 0 }
      } else if (ref.current.subscribe !== subscribe) {
        ref.current.unsubscribe?.()
        ref.current.subscribe = subscribe
        ref.current.unsubscribe = subscribe(() => { ref.current.notified += 1 })
      }
      return getSnapshot()
    },
    resetCursor() { sIdx = 0; rIdx = 0; eIdx = 0; cIdx = 0 },
    cleanup() {
      for (const entry of effects) entry?.cleanup?.()
      for (const ref of refs) ref?.current?.unsubscribe?.()
    },
  }
  return hooks
}

function flatten(node) {
  if (!node || typeof node !== 'object') return []
  return [node, ...(node.children ?? []).flatMap(child => flatten(child))]
}

test('useBackgroundPreference syncs with kodeInterface across port changes, focus refresh, PUT writes, and legacy fallback', async () => {
  const prefSlice = appearanceSource.slice(
    appearanceSource.indexOf('  function kodeInterfaceService('),
    appearanceSource.indexOf('  const emptyAvatarStatuses ='),
  )
  const storage = new Map()
  const windowListeners = new Map()
  const addWindowListener = (type, fn) => {
    const set = windowListeners.get(type) ?? new Set()
    set.add(fn)
    windowListeners.set(type, set)
  }
  const removeWindowListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn)
  }
  const emitWindow = (type, event) => {
    for (const fn of [...(windowListeners.get(type) ?? [])]) fn(event)
  }
  const requests = []
  let remoteState = { tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }
  const env = {
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => { storage.set(key, String(value)) },
    },
    window: {
      addEventListener: addWindowListener,
      removeEventListener: removeWindowListener,
      dispatchEvent: event => emitWindow(event.type, event),
    },
    fetch: async (path, options) => {
      requests.push({ path, options })
      if (options?.method === 'PUT') {
        remoteState = JSON.parse(options.body)
        return { ok: true, json: async () => remoteState }
      }
      return { ok: true, json: async () => ({ ...remoteState }) }
    },
  }
  let ifaceCleanup
  const ifaceCtx = {
    services: new Map(),
    provide(name, service) { this.services.set(name, service); this[name] = service },
    get(name) { return this.services.get(name) },
    effect(fn) { ifaceCleanup = fn() },
  }
  const service = installInterfacePreferences(ifaceCtx, env)
  const hooks = createHookRunner()
  const scope = {
    avatarContext: ifaceCtx,
    localStorage: env.localStorage,
    window: env.window,
    Event,
    useCallback: hooks.useCallback,
    useSyncExternalStore: hooks.useSyncExternalStore,
  }
  vm.runInNewContext(prefSlice, scope)

  const readHook = () => { hooks.resetCursor(); return scope.useBackgroundPreference() }

  // 1. Fresh port (empty localStorage) defaults to 'still' before GET settles, then hydrates to 'motion'.
  assert.equal(readHook()[0], 'still')
  let notifications = 0
  const unsub = service.subscribe(() => { notifications += 1 })
  await settle(); await settle()
  assert.equal(notifications, 1)
  assert.equal(readHook()[0], 'motion', 'remote GET hydrates avatarBackground without falling back to still')

  // 2. Switching mode via setter writes PUT /api/kode/interface-preferences.
  const [, setDisplay] = readHook()
  setDisplay('off')
  assert.equal(readHook()[0], 'off')
  const putReq = requests.at(-1)
  assert.equal(putReq.path, '/api/kode/interface-preferences')
  assert.equal(putReq.options.method, 'PUT')
  assert.equal(JSON.parse(putReq.options.body).avatarBackground, 'off')

  // 3. Another window changes remote back to 'motion'; window focus pulls and updates preference.
  remoteState = { tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }
  emitWindow('focus', { type: 'focus' })
  await settle(); await settle()
  assert.equal(readHook()[0], 'motion', 'window focus refresh restores remote avatarBackground')

  unsub()
  hooks.cleanup()
  ifaceCleanup()

  // 4. Legacy fallback: if kodeInterface has no avatarBackground yet, fall back to kode.avatar-background.
  const legacyStorage = new Map([['kode.avatar-background', 'motion']])
  const legacyHooks = createHookRunner()
  const legacyScope = {
    avatarContext: { get: () => ({ getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }), subscribe: () => () => {}, update() {} }) },
    localStorage: { getItem: k => legacyStorage.get(k) ?? null, setItem: (k, v) => legacyStorage.set(k, v) },
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    Event,
    useCallback: legacyHooks.useCallback,
    useSyncExternalStore: legacyHooks.useSyncExternalStore,
  }
  vm.runInNewContext(prefSlice, legacyScope)
  assert.equal(legacyScope.useBackgroundPreference()[0], 'motion')
  legacyStorage.set('kode.avatar-background', 'off')
  legacyHooks.resetCursor()
  assert.equal(legacyScope.useBackgroundPreference()[0], 'off')
  legacyStorage.set('kode.avatar-background', 'still')
  legacyHooks.resetCursor()
  assert.equal(legacyScope.useBackgroundPreference()[0], 'still')
  legacyStorage.delete('kode.avatar-background')
  legacyHooks.resetCursor()
  assert.equal(legacyScope.useBackgroundPreference()[0], 'still')
  legacyHooks.cleanup()
})

test('BackgroundVideo recovers play() after AbortError on loadeddata, canplay, and window.focus, and shows immediately when readyState >= 2', async () => {
  const videoSlice = appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
    appearanceSource.indexOf('  function localArtworkUrl('),
  )

  // Part A: AbortError on mount, then recovery via onLoadedData, onCanPlay, and window.focus.
  let attempts = 0
  const calls = []
  const docListeners = new Map()
  const winListeners = new Map()
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }
  const video = {
    readyState: 0,
    play() {
      attempts += 1
      calls.push(`play#${attempts}`)
      if (attempts === 1) {
        const err = new Error('The play() request was interrupted: paused to save power')
        err.name = 'AbortError'
        return Promise.reject(err)
      }
      return Promise.resolve()
    },
    pause() { calls.push('pause') },
  }
  const hooks = createHookRunner()
  const scope = {
    React: { useRef: initial => { const r = hooks.useRef(initial); if (r.current === null) r.current = video; return r } },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    window: {
      matchMedia: () => reduced,
      addEventListener: (type, fn) => winListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (winListeners.get(type) === fn) winListeners.delete(type) },
    },
    document: {
      hidden: false,
      addEventListener: (type, fn) => docListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (docListeners.get(type) === fn) docListeners.delete(type) },
    },
    h: (_type, props) => props,
  }
  vm.runInNewContext(videoSlice, scope)

  const render = () => { hooks.resetCursor(); return scope.BackgroundVideo({ src: '/scene.mp4', poster: '/bg.webp', animate: true }) }
  let props = render()
  await settle()
  assert.equal(props['data-frame-ready'], undefined, 'not ready while readyState < 2')
  assert.deepEqual(calls, ['play#1'], 'initial play attempted even when rejected with AbortError')

  props.onLoadedData()
  props = render()
  assert.equal(props['data-frame-ready'], true, 'onLoadedData marks frame ready')
  assert.deepEqual(calls, ['play#1', 'play#2'], 'onLoadedData retries play()')

  props.onCanPlay()
  assert.deepEqual(calls, ['play#1', 'play#2', 'play#3'], 'onCanPlay retries play()')

  assert.equal(typeof winListeners.get('focus'), 'function', 'registers window focus listener')
  winListeners.get('focus')()
  assert.deepEqual(calls, ['play#1', 'play#2', 'play#3', 'play#4'], 'window.focus retries play()')

  hooks.cleanup()
  assert.equal(winListeners.has('focus'), false, 'cleanup removes window focus listener')
  assert.equal(calls.at(-1), 'pause')

  // Part B: mounted with video.readyState >= 2 immediately sets ready -> data-frame-ready: true.
  const cachedVideo = { readyState: 2, play: () => Promise.resolve(), pause() {} }
  const cachedHooks = createHookRunner()
  const cachedScope = {
    React: { useRef: initial => { const r = cachedHooks.useRef(initial); if (r.current === null) r.current = cachedVideo; return r } },
    useState: cachedHooks.useState,
    useEffect: cachedHooks.useEffect,
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    h: (_type, props) => props,
  }
  vm.runInNewContext(videoSlice, cachedScope)
  cachedHooks.resetCursor()
  cachedScope.BackgroundVideo({ src: '/cached.mp4', animate: true })
  cachedHooks.resetCursor()
  const cachedProps = cachedScope.BackgroundVideo({ src: '/cached.mp4', animate: true })
  assert.equal(cachedProps['data-frame-ready'], true, 'readyState >= 2 immediately reveals video without waiting for loadeddata')
  cachedHooks.cleanup()
})

test('AvatarChoices syncs display when external background changes so confirming does not overwrite back to still', async () => {
  const choicesSlice = modelSource.slice(
    modelSource.indexOf('  function AvatarChoices('),
    modelSource.indexOf('  function openAvatarDialog('),
  )
  const hooks = createHookRunner()
  let currentBg = 'still'
  const written = []
  const chosen = []
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useRef: hooks.useRef,
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'a1', name: 'Alpha', background: '/a1.webp', backgroundVideo: '/a1.mp4' }], error: '' }),
    useBackgroundPreference: () => [currentBg, next => { currentBg = next; written.push(next) }],
    localArtworkUrl: value => value,
    BackgroundVideo: 'video-preview',
    loadAvatars: async () => {},
    AgentAvatar: 'avatar',
    Button: 'button',
    Failure: 'failure',
    IconPlusOutlineRegular: 'plus',
    IconEditOutlineRegular: 'edit',
    transport: { current: 'local' },
  }
  vm.runInNewContext(choicesSlice, scope)

  const render = () => {
    hooks.resetCursor()
    return scope.AvatarChoices({
      profile: { avatar: { id: 'a1' } },
      onCancel() {},
      onChoose: async id => { chosen.push(id) },
    })
  }

  // Initial render with background = 'still'.
  render()
  // External preference bar switches background to 'motion'.
  currentBg = 'motion'
  render() // runs useEffect(() => setDisplay(background), [background])
  const tree = render() // reflects updated display === 'motion'
  const motionBtn = flatten(tree).find(n => n.type === 'button' && n.children.includes('动态'))
  assert.equal(motionBtn.props['aria-pressed'], true, 'local mode control syncs to external motion preference')

  const applyBtn = flatten(tree).find(n => n.children.includes('确认应用'))
  applyBtn.props.onClick()
  await settle()
  assert.deepEqual(chosen, ['a1'])
  assert.deepEqual(written, ['motion'], 'confirming apply keeps motion instead of overwriting back to still')
  hooks.cleanup()
})

test('BotAppearanceInline status tag reflects effective mode instead of claiming active dynamic background under still or off', () => {
  const inlineSlice = botProfileSource.slice(
    botProfileSource.indexOf('  function BotAppearanceInline('),
    botProfileSource.indexOf('  /** 资料卡横幅:'),
  )
  const renderWith = ({ display, avatar }) => {
    const hooks = createHookRunner()
    const scope = {
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useState: hooks.useState,
      useRef: hooks.useRef,
      useAvatarLibrary: () => ({ loaded: true, avatars: avatar ? [avatar] : [], error: '' }),
      useBackgroundPreference: () => [display, () => {}],
      botProfile: draft => ({ name: draft.name ?? 'Bot', type: 'dsh' }),
      botArtwork: (lib, draft) => lib.avatars.find(a => a.id === draft.avatar),
      localArtworkUrl: value => value,
      AgentAvatar: 'AgentAvatar',
      BackgroundVideo: 'BackgroundVideo',
      SettingsTag: 'SettingsTag',
      Button: 'Button',
      Failure: 'Failure',
      LoadingStatus: 'LoadingStatus',
      SkeletonBar: 'SkeletonBar',
      IconPlusOutlineRegular: 'IconPlus',
      kodeT: (text, params) => params ? text.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '') : text,
    }
    vm.runInNewContext(inlineSlice, scope)
    const tree = scope.BotAppearanceInline({ bot: { id: 'b1' }, draft: { name: 'Bot', avatar: avatar?.id ?? null }, busy: false, onChange: async () => {} })
    const tag = flatten(tree).find(n => n.type === 'SettingsTag')
    return { tone: tag.props.tone, text: tag.children.join('') }
  }

  const withVideo = { id: 'v1', name: 'VideoBot', background: '/v1.webp', backgroundVideo: '/v1.mp4' }
  const stillOnly = { id: 's1', name: 'StillBot', background: '/s1.webp' }
  const noBg = { id: 'n1', name: 'PlainBot' }

  const stillWithVideo = renderWith({ display: 'still', avatar: withVideo })
  assert.equal(stillWithVideo.tone, 'kind', 'video under still mode is not highlighted as active info')
  assert.equal(stillWithVideo.text, '已设为静态')
  assert.doesNotMatch(stillWithVideo.text, /动态/)

  const motionWithVideo = renderWith({ display: 'motion', avatar: withVideo })
  assert.equal(motionWithVideo.tone, 'info')
  assert.equal(motionWithVideo.text, '动态背景已启用')

  const offWithVideo = renderWith({ display: 'off', avatar: withVideo })
  assert.equal(offWithVideo.tone, 'kind')
  assert.equal(offWithVideo.text, '背景已关闭')

  const stillOnlyTag = renderWith({ display: 'still', avatar: stillOnly })
  assert.equal(stillOnlyTag.tone, 'kind')
  assert.equal(stillOnlyTag.text, '静态背景')

  const noBgTag = renderWith({ display: 'motion', avatar: noBg })
  assert.equal(noBgTag.tone, 'kind')
  assert.equal(noBgTag.text, '无配套背景')
})

test('macOS [data-conversation-content] uses background-color and preserves background-image in headless Chrome', async () => {
  // Extract the actual runtime stylesheet produced by src/agent-client/styles.js.
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })

  // 1. Static CSS check for both non-drawer and drawer macOS conversation-content rules.
  const nonDrawerBlock = css.match(/html\[data-kode-platform=macos\] \[data-slot="root"\] > \[class\$="_frame"\]:not\(\[data-sidebar-drawer\]\) \{[\s\S]*?& > \[class\$="_centerCol"\] \[data-phase\] > \[data-conversation-content\],[\s\S]*?\{([\s\S]*?)\}/)
  assert.ok(nonDrawerBlock, 'found macOS non-drawer conversation-content rule')
  assert.match(nonDrawerBlock[1], /background-color:\s*var\(--dsw-alias-bg-base\)/)
  assert.doesNotMatch(nonDrawerBlock[1], /(?:^|[;\s])background:\s*var\(--dsw-alias-bg-base\)/)

  const drawerBlock = css.match(/html\[data-kode-platform=macos\] \[data-slot="root"\] > \[class\$="_frame"\]\[data-sidebar-drawer\] \{[\s\S]*?& > \[class\$="_centerCol"\] \[data-phase\] > \[data-conversation-content\],[\s\S]*?\{([\s\S]*?)\}/)
  assert.ok(drawerBlock, 'found macOS drawer conversation-content rule')
  assert.match(drawerBlock[1], /background-color:\s*var\(--dsw-alias-bg-base\)/)
  assert.doesNotMatch(drawerBlock[1], /(?:^|[;\s])background:\s*var\(--dsw-alias-bg-base\)/)

  // 2. Real headless Chrome computed-style verification when Chrome is available.
  const chromeCandidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  const chrome = chromeCandidates.find(path => existsSync(path))
  if (!chrome) return

  const dir = await mkdtemp(join(tmpdir(), 'kode-wallpaper-css-'))
  try {
    const htmlPath = join(dir, 'scene.html')
    const html = `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8">
<style>:root { --dsw-alias-bg-base: rgb(24, 25, 28); --dsw-alias-border-l3: rgb(50, 50, 50); }</style>
<style>${css}</style>
</head>
<body>
  <div data-slot="root">
    <div class="x_frame">
      <div class="x_centerCol">
        <div data-phase="active">
          <div id="scene-regular" data-conversation-content data-kode-scene style="--kode-scene-image: url(&quot;https://example.test/bg-regular.webp&quot;)"></div>
        </div>
      </div>
    </div>
    <div class="x_frame" data-sidebar-drawer>
      <div class="x_centerCol">
        <div data-phase="active">
          <div id="scene-drawer" data-conversation-content data-kode-scene style="--kode-scene-image: url(&quot;https://example.test/bg-drawer.webp&quot;)"></div>
        </div>
      </div>
    </div>
  </div>
  <pre id="out"></pre>
  <script>
    const read = id => {
      const style = getComputedStyle(document.getElementById(id))
      return { backgroundImage: style.backgroundImage, backgroundColor: style.backgroundColor }
    }
    document.getElementById('out').textContent = JSON.stringify({
      regular: read('scene-regular'),
      drawer: read('scene-drawer'),
    })
  </script>
</body>
</html>`
    await writeFile(htmlPath, html, 'utf8')
    const dumped = execFileSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--dump-dom',
      `file://${htmlPath}`,
    ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome dumped computed style JSON')
    const decoded = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    const result = JSON.parse(decoded)

    assert.notEqual(result.regular.backgroundImage, 'none', 'non-drawer macOS conversation-content keeps background-image')
    assert.match(result.regular.backgroundImage, /bg-regular\.webp/)
    assert.match(result.regular.backgroundImage, /linear-gradient/)
    assert.equal(result.regular.backgroundColor, 'rgb(24, 25, 28)')

    assert.notEqual(result.drawer.backgroundImage, 'none', 'drawer macOS conversation-content keeps background-image')
    assert.match(result.drawer.backgroundImage, /bg-drawer\.webp/)
    assert.match(result.drawer.backgroundImage, /linear-gradient/)
    assert.equal(result.drawer.backgroundColor, 'rgb(24, 25, 28)')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConversationBackground & resolveSessionAvatarId: partner main keeps partner scene; partner child, grandchild, and ordinary child load own model/rule scene (still & video) without { id: null, url } short-circuit', () => {
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const ruleNormSlice = modelSource.slice(
    modelSource.indexOf('  function normalizeModelForAvatarRules('),
    modelSource.indexOf('  let avatarRulesState ='),
  )
  const ruleResolveSlice = modelSource.slice(
    modelSource.indexOf('  function avatarArtworkById('),
    modelSource.indexOf('  function avatarRulePreviewProfile('),
  )

  const avatars = [
    { id: 'gallery/立华奏', name: '立华奏', background: '/api/kode/avatars/media?avatar=kanade&kind=background.webp', backgroundVideo: '/api/kode/avatars/media?avatar=kanade&kind=background.mp4' },
    { id: 'gallery/DeepSeek娘', name: 'DeepSeek娘', background: '/api/kode/avatars/media?avatar=deepseek&kind=background.webp', backgroundVideo: '/api/kode/avatars/media?avatar=deepseek&kind=background.mp4' },
    { id: 'gallery/Gemini娘', name: 'Gemini娘', background: '/api/kode/avatars/media?avatar=gemini&kind=background.png', backgroundVideo: '/api/kode/avatars/media?avatar=gemini&kind=background.mp4' },
    { id: 'gallery/Opus娘', name: 'Opus娘', background: '/api/kode/avatars/media?avatar=opus&kind=background.webp' },
  ]
  const rules = [
    { id: 'r-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
    { id: 'r-gemini', enabled: true, agents: ['all'], models: { families: ['gemini', 'gemini-neon'], custom: [] }, avatarId: 'gallery/Gemini娘' },
  ]
  const partnerBot = {
    id: 'bot-kanade',
    name: '小奏-Kode',
    avatar: 'gallery/立华奏',
    main_session_id: 's-main',
    sessions: [
      { id: 's-main', kind: 'main', title: '小奏-Kode' },
      { id: 's-partner-child', kind: 'subtask', title: 'Fix-Wallpaper', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
    ],
  }
  const treeLinks = [
    { parent: 's-main', child: 's-partner-child', kind: 'helper', model: 'deepseek-v4.1-flash' },
    { parent: 's-partner-child', child: 's-partner-grandchild', kind: 'helper', model: 'google/gemini-4.5-neon(high)' },
    { parent: 's-ord-parent', child: 's-ord-child', kind: 'helper', model: 'deepseek/deepseek-v4.2-flash' },
  ]

  function renderBackground({ sessionId, host = 'local', display = 'still', row = null, data = null }) {
    const hooks = createHookRunner()
    const styleProps = new Map()
    const attrs = new Map()
    const rootEl = {
      style: {
        setProperty: (k, v) => styleProps.set(k, v),
        removeProperty: k => styleProps.delete(k),
      },
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
    }
    const portals = []
    const scope = {
      React: { Fragment: 'fragment' },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useCallback: hooks.useCallback,
      transport: null,
      BackgroundVideo: 'BackgroundVideo',
      useDirectory: () => ({ data }),
      useAvatarLibrary: () => ({ loaded: true, avatars }),
      useBackgroundPreference: () => [display, () => {}],
      useWorkspaceDirectory: () => ({ current: host, hosts: [{ id: host, sessions: row ? [row] : [] }] }),
      useBotsData: () => ({ bots: [partnerBot], agents: [] }),
      useAvatarRules: () => ({ rules, loaded: true }),
      useSessionTreeLinks: () => treeLinks,
      botOfSession: (roster, sid, _byId, links) => {
        const chain = new Set([sid])
        let cur = sid
        for (let i = 0; i < 4; i++) {
          const link = (links ?? []).find(item => item.child === cur)
          if (!link) break
          chain.add(link.parent)
          cur = link.parent
        }
        return roster?.bots?.find(b => chain.has(b.main_session_id) || b.sessions?.some(s => chain.has(s.id)))
      },
    }
    vm.runInNewContext([
      ruleNormSlice,
      '  const avatarRulesState = { rules: [] }\n',
      ruleResolveSlice,
      bgSlice,
    ].join('\n'), scope)

    const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
    hooks.resetCursor()
    const first = scope.ConversationBackground({ sessionId, sessions })
    // Mount anchor ref -> sets rootEl -> re-render
    first.children[0].props.ref({ closest: selector => selector === '[data-conversation-content]' ? rootEl : null })
    portals.length = 0
    hooks.resetCursor()
    scope.ConversationBackground({ sessionId, sessions })
    const videoNode = portals[0] ? flatten(portals[0].node).find(n => n.type === 'BackgroundVideo') : null
    const snapshot = {
      sceneImage: styleProps.get('--kode-scene-image') ?? null,
      hasSceneAttr: attrs.has('data-kode-scene'),
      videoSrc: videoNode?.props?.src ?? null,
      videoAnimate: videoNode?.props?.animate ?? null,
    }
    hooks.cleanup()
    return snapshot
  }

  // 1. Partner main session (local) retains partner background (still & motion)
  const mainStill = renderBackground({
    sessionId: 's-main',
    display: 'still',
    row: { id: 's-main', agent: { id: 'claude', type: 'claude', avatar: { id: null, url: '/default.png' } }, model: 'claude-opus-4-6' },
    data: { currentProfile: { id: 'claude', type: 'claude' }, selection: { model: 'claude-opus-4-6' } },
  })
  assert.equal(mainStill.hasSceneAttr, true)
  assert.match(mainStill.sceneImage, /avatar=kanade&kind=background\.webp/)
  assert.equal(mainStill.videoSrc, null, 'still mode does not mount video portal when static image exists')

  const mainMotion = renderBackground({
    sessionId: 's-main',
    display: 'motion',
    row: { id: 's-main', agent: { id: 'claude', type: 'claude' } },
  })
  assert.match(mainMotion.videoSrc, /avatar=kanade&kind=background\.mp4/)
  assert.equal(mainMotion.videoAnimate, true)

  // 2. Non-local host NEVER uses local partner bot.avatar even if sessionId matches main_session_id
  const remoteMain = renderBackground({
    sessionId: 's-main',
    host: 'ssh:dev-box',
    display: 'still',
    row: { id: 's-main', agent: { id: 'tcodex', type: 'codex' }, model: 'deepseek-v4.1-flash' },
  })
  assert.doesNotMatch(String(remoteMain.sceneImage), /kanade/)
  assert.match(String(remoteMain.sceneImage), /avatar=deepseek&kind=background\.webp/)

  // 3. Partner child session (小奏-Kode -> Fix-Wallpaper with DeepSeek) loads DeepSeek娘 scene (still & motion), NOT 立华奏, even with { id: null, url } on row.agent.avatar!
  const partnerChildStill = renderBackground({
    sessionId: 's-partner-child',
    display: 'still',
    row: { id: 's-partner-child', agent: { id: 'tcodex', type: 'codex', avatar: { id: null, url: '/api/kode/avatars/media?type=codex&state=idle' } }, model: 'deepseek-v4.1-flash' },
    data: { currentProfile: { id: 'tcodex', type: 'codex', avatar: { id: null, url: '/api/kode/avatars/media?type=codex&state=idle' } }, selection: { model: 'deepseek-v4.1-flash' } },
  })
  assert.equal(partnerChildStill.hasSceneAttr, true)
  assert.match(partnerChildStill.sceneImage, /avatar=deepseek&kind=background\.webp/, 'partner child loads own DeepSeek娘 background, not 立华奏')

  const partnerChildMotion = renderBackground({
    sessionId: 's-partner-child',
    display: 'motion',
    row: { id: 's-partner-child', agent: { id: 'tcodex', type: 'codex', avatar: { id: null, url: '/fallback.png' } } },
    data: { currentProfile: { id: 'tcodex', type: 'codex' }, selection: {} },
  })
  assert.match(partnerChildMotion.videoSrc, /avatar=deepseek&kind=background\.mp4/, 'partner child resolves model via botSession/treeLink and plays dynamic background.mp4')
  assert.equal(partnerChildMotion.videoAnimate, true)

  // 4. Partner grandchild session (小奏-Kode -> child -> grandchild with Gemini) loads Gemini娘 (.png + background.mp4)
  const grandchildMotion = renderBackground({
    sessionId: 's-partner-grandchild',
    display: 'motion',
    row: { id: 's-partner-grandchild', agent: { id: 'antigravity', type: 'antigravity', avatar: { id: null, url: '/fallback.png' } } },
    data: { currentProfile: { id: 'antigravity', type: 'antigravity' }, selection: {} },
  })
  assert.equal(grandchildMotion.hasSceneAttr, true)
  assert.match(grandchildMotion.sceneImage, /avatar=gemini&kind=background\.png/)
  assert.match(grandchildMotion.videoSrc, /avatar=gemini&kind=background\.mp4/)

  // 5. Ordinary rule-matched child session loads own DeepSeek娘 background via treeLink model
  const ordChild = renderBackground({
    sessionId: 's-ord-child',
    display: 'still',
    row: { id: 's-ord-child', agent: { id: 'dsh', type: 'dsh', avatar: { id: null, url: '/fallback.png' } } },
    data: null,
  })
  assert.equal(ordChild.hasSceneAttr, true)
  assert.match(ordChild.sceneImage, /avatar=deepseek&kind=background\.webp/)

  // 6. { id: null, url } on row.agent.avatar does NOT short-circuit explicit data.currentProfile.avatar.id
  const explicitFallback = renderBackground({
    sessionId: 's-ord-child',
    display: 'still',
    row: { id: 's-ord-child', agent: { id: 'claude', type: 'claude', avatar: { id: null, url: '/fallback.png' } }, model: 'deepseek-v4.1-flash' },
    data: { currentProfile: { id: 'claude', type: 'claude', avatar: { id: 'gallery/Opus娘', url: '/opus.png' } }, selection: { model: 'deepseek-v4.1-flash' } },
  })
  assert.match(explicitFallback.sceneImage, /avatar=opus&kind=background\.webp/, '{ id: null, url } on row falls through to explicit currentProfile.avatar.id')
})
