import { readSection } from '../scripts/client-section.js'
import { headlessArgs, launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { installInterfacePreferences } from '../packages/transport/interface.js'

const agentClientSource = await readFile(new URL('../src/agent-client.js', import.meta.url), 'utf8')
const appearanceSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
const modelSource = await readFile(new URL('../src/agent-client/agent-appearance-and-model.js', import.meta.url), 'utf8')
const botProfileSource = await readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
const stylesSource = readSection('styles.js')
const paSource = readSection('pa-cockpit.js')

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
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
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
    paused: true,
    ended: false,
    play() {
      attempts += 1
      calls.push(`play#${attempts}`)
      if (attempts <= 3) {
        const err = new Error('The play() request was interrupted: paused to save power')
        err.name = 'AbortError'
        return Promise.reject(err)
      }
      this.paused = false
      return Promise.resolve()
    },
    pause() { this.paused = true; calls.push('pause') },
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
  scope.navigator = {}
  Object.assign(scope.document, { hasFocus: () => true, documentElement: { hasAttribute: () => false } })
  vm.runInNewContext(videoSlice, scope)

  const render = () => { hooks.resetCursor(); return scope.BackgroundVideo({ src: '/scene.mp4', poster: '/bg.webp', animate: true }) }
  let props = render()
  await settle()
  assert.equal(props['data-frame-ready'], undefined, 'not ready while readyState < 2')
  assert.deepEqual(calls, [], 'does not prematurely call play() while readyState < 2')

  video.readyState = 2
  props.onLoadedData()
  await settle()
  props = render()
  assert.equal(props['data-frame-ready'], true, 'onLoadedData marks frame ready')
  assert.deepEqual(calls, ['play#1'], 'onLoadedData attempts play() once readyState >= 2')

  video.readyState = 3
  props.onCanPlay()
  await settle()
  assert.deepEqual(calls, ['play#1', 'play#2'], 'onCanPlay retries play()')

  assert.equal(typeof winListeners.get('focus'), 'function', 'registers window focus listener')
  winListeners.get('focus')()
  await settle()
  assert.deepEqual(calls, ['play#1', 'play#2', 'play#3'], 'window.focus retries play()')

  docListeners.get('visibilitychange')()
  await settle()
  assert.deepEqual(calls, ['play#1', 'play#2', 'play#3', 'play#4'], 'visibilitychange resets abortRetryCount and recovers playback')

  // Once video is already playing (!video.paused), repeated canplay/focus must NOT call play() again.
  props.onCanPlay()
  winListeners.get('focus')()
  assert.deepEqual(calls, ['play#1', 'play#2', 'play#3', 'play#4'], 'deduplicates play() when already playing')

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
  cachedScope.navigator = {}
  Object.assign(cachedScope.document, { hasFocus: () => true, documentElement: { hasAttribute: () => false } })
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

  // Wallpaper must paint full-bleed across 100% of [data-conversation-content] without
  // transcript-column width confinement or side-feather black masks.
  const sceneRoot = css.match(/\[data-conversation-content\]\[data-kode-scene\]\{([\s\S]*?)\}/)
  assert.ok(sceneRoot, 'found scene root rule')
  assert.match(sceneRoot[1], /background-image:linear-gradient\(var\(--kode-scene-scrim\)/)
  assert.match(sceneRoot[1], /background-size:cover/)
  assert.match(sceneRoot[1], /background-position:center/)
  assert.doesNotMatch(css, /\[data-conversation-content\]\[data-kode-scene\]::before/)
  assert.doesNotMatch(css, /--kode-scene-width|--kode-scene-feather/)
  const videoRule = css.match(/\.kode-scene-video\{([^}]*)\}/)
  assert.ok(videoRule, 'found .kode-scene-video rule')
  assert.match(videoRule[1], /(?:^|;)inset:0(?:;|$)/)
  assert.doesNotMatch(videoRule[1], /mask-image|--kode-scene-width/)
  const videoElRule = css.match(/\.kode-scene-video>video\{([^}]*)\}/)
  assert.ok(videoElRule, 'found .kode-scene-video>video rule')
  assert.match(videoElRule[1], /(?:^|;)opacity:1(?:;|$)/)
  assert.match(videoElRule[1], /(?:^|;)filter:none(?:;|$)/)
  const scrimRule = css.match(/\.kode-scene-video::after\{([^}]*)\}/)
  assert.ok(scrimRule, 'found .kode-scene-video::after uniform scrim rule')
  assert.match(scrimRule[1], /--kode-reading-mask-alpha/)
  assert.match(scrimRule[1], /--kode-scene-scrim-alpha/)

  // 2. Real headless Chrome widescreen computed-style verification when Chrome is available.
  const chrome = resolveChrome()
  if (!chrome) return

  const dir = await mkdtemp(join(tmpdir(), 'kode-wallpaper-css-'))
  try {
    const regularImg = join(dir, 'bg-regular.webp')
    const drawerImg = join(dir, 'bg-drawer.webp')
    const profileDir = join(dir, 'chrome-profile')
    await writeFile(regularImg, '')
    await writeFile(drawerImg, '')
    const htmlPath = join(dir, 'scene.html')
    const html = `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8">
<style>:root { --dsw-alias-bg-base: rgb(24, 25, 28); --dsw-alias-border-l3: rgb(50, 50, 50); --dsh-chat-content-width: 880px; } body { margin: 0; } [data-conversation-content] { width: 1400px; height: 600px; }</style>
<style>${css}</style>
</head>
<body>
  <div data-slot="root">
    <div class="x_frame">
      <div class="x_centerCol">
        <div data-phase="active">
          <div id="scene-regular" data-conversation-content data-kode-scene style="--kode-scene-image: url(&quot;file://${regularImg}&quot;)"></div>
        </div>
      </div>
    </div>
    <div class="x_frame" data-sidebar-drawer>
      <div class="x_centerCol">
        <div data-phase="active">
          <div id="scene-drawer" data-conversation-content data-kode-scene style="--kode-scene-image: url(&quot;file://${drawerImg}&quot;);--dsh-chat-end-inset:320px"></div>
        </div>
      </div>
    </div>
  </div>
  <pre id="out"></pre>
  <script>
    const read = id => {
      const el = document.getElementById(id)
      const style = getComputedStyle(el)
      const before = getComputedStyle(el, '::before')
      const rect = el.getBoundingClientRect()
      return {
        backgroundImage: style.backgroundImage,
        backgroundSize: style.backgroundSize,
        backgroundPosition: style.backgroundPosition,
        backgroundColor: style.backgroundColor,
        maskImage: style.maskImage || style.webkitMaskImage,
        beforeContent: before.content,
        rootLeft: rect.left,
        rootWidth: rect.width,
      }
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
      ...headlessArgs,
      '--window-size=1600,900',
      '--disable-gpu',
      '--no-sandbox',
      `--user-data-dir=${profileDir}`,
      '--dump-dom',
      `file://${htmlPath}`,
    ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome dumped computed style JSON')
    const decoded = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    const result = JSON.parse(decoded)

    for (const [name, art] of [['regular', /bg-regular\.webp/], ['drawer', /bg-drawer\.webp/]]) {
      const scene = result[name]
      assert.notEqual(scene.backgroundImage, 'none', `${name} macOS conversation-content keeps background-image`)
      assert.match(scene.backgroundImage, art)
      assert.match(scene.backgroundImage, /linear-gradient/)
      assert.equal(scene.backgroundSize, 'cover', `${name} scene covers 100% of [data-conversation-content]`)
      assert.equal(scene.backgroundPosition, '50% 50%')
      assert.equal(scene.backgroundColor, 'rgb(24, 25, 28)')
      assert.equal(scene.maskImage, 'none', `${name} scene has no side-feather mask`)
      assert.equal(scene.beforeContent, 'none', `${name} scene does not confine artwork into a ::before column`)
      assert.equal(scene.rootWidth, 1400, `${name} widescreen root spans full 1400px`)
    }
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

test('loadAvatars keeps loaded=false on cold-start failure and automatically recovers on retry/mount/focus', async () => {
  const loaderSlice = appearanceSource.slice(
    0,
    appearanceSource.indexOf('  function kodeInterfaceService('),
  )
  let attempts = 0
  let shouldFail = true
  const winListeners = new Map()
  const docListeners = new Map()
  const hooks = createHookRunner()
  const scope = {
    setTimeout: (fn, delay) => setTimeout(fn, Math.min(delay, 15)),
    clearTimeout,
    useEffect: hooks.useEffect,
    useSyncExternalStore: hooks.useSyncExternalStore,
    window: {
      addEventListener: (type, fn) => winListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (winListeners.get(type) === fn) winListeners.delete(type) },
    },
    document: {
      hidden: false,
      addEventListener: (type, fn) => docListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (docListeners.get(type) === fn) docListeners.delete(type) },
    },
    fetchHost: async () => {
      attempts += 1
      if (shouldFail) return { ok: false, status: 503, json: async () => ({ error: 'starting up' }) }
      return { ok: true, status: 200, json: async () => ({ avatars: [{ id: 'gallery/kanade', name: '立华奏', backgroundVideo: '/kanade.mp4' }], canRename: true }) }
    },
    parseHostJson: async res => res.json(),
  }
  vm.runInNewContext(`${loaderSlice}\nglobalThis.readAvatarSnapshot = avatarSnapshotOf\n`, scope)

  const first = await scope.loadAvatars()
  assert.equal(first.loaded, false, 'cold-start failure must NOT lock avatarSnapshot.loaded to true')
  assert.equal(first.error, 'starting up')
  assert.equal(first.avatars.length, 0)

  // Mount useAvatarLibrary(true) so focus/visibility recovery is installed too, and verify backoff retry recovers automatically.
  hooks.resetCursor()
  const mounted = scope.useAvatarLibrary(true)
  assert.equal(mounted.loaded, false)
  assert.equal(typeof winListeners.get('focus'), 'function', 'registers window focus recovery listener')

  // Once backend becomes ready, backoff retry recovers automatically without force=true.
  shouldFail = false
  const deadline = Date.now() + 1000
  while (!scope.readAvatarSnapshot().loaded && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(attempts >= 2, 'automatically retried after cold-start failure')
  assert.equal(scope.readAvatarSnapshot().loaded, true)
  assert.equal(scope.readAvatarSnapshot().error, '')
  assert.equal(scope.readAvatarSnapshot().avatars[0].id, 'gallery/kanade')
  hooks.cleanup()
})

test('BackgroundVideo uses preload=auto and autoPlay when animate=true, recovers via onLoadedMetadata, and exposes data-playing and error types', async () => {
  const videoSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
    appearanceSource.indexOf('  function localArtworkUrl('),
  )

  let playAttempt = 0
  const calls = []
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }
  const video = {
    readyState: 1,
    paused: true,
    ended: false,
    muted: false,
    error: null,
    play() {
      playAttempt += 1
      calls.push(`play#${playAttempt}`)
      if (playAttempt === 1) {
        const err = new Error('interrupted')
        err.name = 'AbortError'
        return Promise.reject(err)
      }
      if (playAttempt === 3) {
        const err = new Error('blocked')
        err.name = 'NotAllowedError'
        return Promise.reject(err)
      }
      this.paused = false
      return Promise.resolve()
    },
    pause() { this.paused = true; calls.push('pause') },
  }
  const hooks = createHookRunner()
  const scope = {
    React: { useRef: initial => { const r = hooks.useRef(initial); if (r.current === null) r.current = video; return r } },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    h: (_type, props) => props,
  }
  scope.navigator = {}
  Object.assign(scope.document, { hasFocus: () => true, documentElement: { hasAttribute: () => false } })
  vm.runInNewContext(videoSlice, scope)

  const render = (animate = true) => {
    hooks.resetCursor()
    return scope.BackgroundVideo({ src: '/scene.mp4', poster: '/bg.webp', animate, onFailure: () => calls.push('onFailure') })
  }

  let props = render(true)
  assert.equal(props.preload, 'auto', 'animate=true must use preload=auto even when poster is provided')
  assert.equal(props.autoPlay, true, 'animate=true enables autoPlay')
  assert.equal(video.muted, true, 'imperatively forces muted=true before play()')
  await settle()
  assert.deepEqual(calls, [], 'waits for readyState >= 2 instead of locking playPending at readyState=1')

  // Once readyState reaches 2, onLoadedMetadata / onLoadedData drives play() and exposes AbortError -> recovery
  video.readyState = 2
  props.onLoadedMetadata()
  await settle()
  props = render(true)
  assert.equal(props['data-playing'], 'false')
  assert.equal(props['data-play-error'], 'AbortError', 'exposes AbortError on DOM instead of swallowing silently')

  props.onLoadedData()
  await settle()
  props = render(true)
  assert.deepEqual(calls.slice(0, 2), ['play#1', 'play#2'])
  assert.equal(props['data-playing'], 'true')
  assert.equal(props['data-play-error'], undefined, 'clears error once playback succeeds')

  // onPause -> data-playing=false; onPlaying -> ready + data-playing=true
  props.onPause()
  props = render(true)
  assert.equal(props['data-playing'], 'false')

  props.onPlaying()
  props = render(true)
  assert.equal(props['data-frame-ready'], true)
  assert.equal(props['data-playing'], 'true')

  // NotAllowedError surfaced on data-play-error when retrying from paused state
  video.paused = true
  props.onLoadedMetadata()
  await settle()
  props = render(true)
  assert.equal(props['data-playing'], 'false')
  assert.equal(props['data-play-error'], 'NotAllowedError')

  // MediaError surfaced on onError and invokes onFailure
  video.error = { code: 4 }
  props.onError()
  props = render(true)
  assert.equal(props['data-frame-ready'], undefined)
  assert.equal(props['data-playing'], 'false')
  assert.equal(props['data-play-error'], 'MediaError(4)')
  assert.ok(calls.includes('onFailure'))

  // Still mode (animate=false) with poster uses preload=none and autoPlay=false
  props = render(false)
  assert.equal(props.preload, 'none')
  assert.equal(props.autoPlay, false)
  assert.equal(props['data-playing'], 'false')
  hooks.cleanup()
})

test('agent-client injects kodeInterface and mounts ConversationBackground persistently via conversation.session instead of conversation.input.overlay, and auto-triggers refreshBots', () => {
  // 1. Static wiring checks on src/agent-client.js
  assert.match(agentClientSource, /inject:\s*\[[^\]]*'kodeInterface'/, 'agent-client explicitly injects kodeInterface')
  assert.doesNotMatch(agentClientSource, /id:\s*'kode-conversation-background'/, 'ConversationBackground is removed from ephemeral conversation.input.overlay')
  assert.match(agentClientSource, /wrapSlot\(ctx,\s*'conversation\.session'[\s\S]*?ConversationSessionHost/, 'ConversationBackground is mounted via persistent conversation.session wrapper')

  // 2. Runtime behavior of ConversationSessionHost + ConversationBackground auto refreshBots + data-scene-mode
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const hooks = createHookRunner()
  let refreshBotsCalls = 0
  const portals = []
  const attrs = new Map()
  const styleProps = new Map()
  const rootEl = {
    style: { setProperty: (k, v) => styleProps.set(k, v), removeProperty: k => styleProps.delete(k) },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  }
  const scope = {
    React: { Fragment: 'fragment' },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useCallback: hooks.useCallback,
    transport: null,
    BackgroundVideo: 'BackgroundVideo',
    BotSettingsViewBridge: 'BotSettingsViewBridge',
    useDirectory: () => ({ data: { currentProfile: { id: 'claude', avatar: { id: 'gallery/kanade' } } } }),
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/kanade', background: '/k.webp', backgroundVideo: '/k.mp4' }] }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => null,
    refreshBots: () => { refreshBotsCalls += 1; return Promise.resolve() },
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  vm.runInNewContext(bgSlice, scope)

  // ConversationSessionHost resolves sessionId from useSession when props.sessionId is omitted
  const hostTree = scope.ConversationSessionHost({
    native: 'NativeSessionViews',
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    useSession: sel => sel({ sessionId: 's-persist' }),
  })
  const nodes = flatten(hostTree)
  assert.ok(nodes.some(n => n.type === 'BotSettingsViewBridge' && n.props.native === 'NativeSessionViews'))
  const bgNode = nodes.find(n => n.type === scope.ConversationBackground)
  assert.ok(bgNode, 'ConversationSessionHost mounts ConversationBackground')
  assert.equal(bgNode.props.sessionId, 's-persist')

  // Render ConversationBackground and verify refreshBots() is triggered once when roster is null, and portal marks data-scene-mode="motion"
  hooks.resetCursor()
  const bgFirst = scope.ConversationBackground(bgNode.props)
  assert.equal(refreshBotsCalls, 1, 'triggers refreshBots once when local partner roster is not ready')
  bgFirst.children[0].props.ref({ closest: selector => selector === '[data-conversation-content]' ? rootEl : null })
  portals.length = 0
  hooks.resetCursor()
  scope.ConversationBackground(bgNode.props)
  assert.equal(refreshBotsCalls, 1, 'does not spam refreshBots on subsequent re-renders')
  assert.equal(portals.length, 1)
  assert.equal(portals[0].node.props['data-scene-mode'], 'motion')
  hooks.cleanup()
})

test('headless Chrome: dynamic video wallpaper plays with preload=auto, raises opacity with readability scrim in light & dark themes, and survives composer approval takeover', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) { t.skip('headless Chrome is not installed'); return }

  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  const paStylesStart = paSource.indexOf('  const PA_STYLES = `')
  const paStylesEnd = paSource.indexOf('  function installPaCockpitStyles(', paStylesStart)
  assert.ok(paStylesStart > 0 && paStylesEnd > paStylesStart, 'found PA_STYLES in pa-cockpit.js')
  const paCss = new Function(`${paSource.slice(paStylesStart, paStylesEnd)}\nreturn PA_STYLES`)()

  const dir = await mkdtemp(join(tmpdir(), 'kode-wallpaper-motion-'))
  const videoPath = join(dir, 'loop.mp4')
  let hasRealVideo = false
  try {
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath,
    ], { stdio: 'ignore', timeout: 10000 })
    hasRealVideo = existsSync(videoPath)
  } catch {
    hasRealVideo = false
  }

  const videoBytes = hasRealVideo ? await readFile(videoPath) : null
  const posterSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#334466"/></svg>')

  const server = createServer((req, res) => {
    if (req.url === '/loop.mp4' && videoBytes) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': videoBytes.length, 'accept-ranges': 'bytes' })
      res.end(videoBytes)
      return
    }
    if (req.url === '/poster.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'content-length': posterSvg.length })
      res.end(posterSvg)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root { --dsw-alias-bg-base: rgb(255, 255, 255); --dsw-alias-border-l2: rgb(210, 210, 210); --dsh-chat-content-width: 880px; --dsw-mask-blur: blur(12px); }
  body[data-ds-dark-theme] { --dsw-alias-bg-base: rgb(24, 25, 28); --dsw-alias-border-l2: rgb(60, 62, 68); }
  /* Mirror .kode-pa-page.is-incognito overriding --pa-canvas so the test proves .kode-pa-scene-video inherits --pa-canvas rather than --dsw-alias-bg-base. */
  .kode-pa-page { --pa-canvas: rgb(244, 246, 250); }
  body[data-ds-dark-theme] .kode-pa-page { --pa-canvas: rgb(16, 20, 32); }
  body { margin: 0; }
  [data-conversation-content] { width: 1400px; height: 600px; }
  .kode-pa-chat-panel { width: 1200px; height: 500px; }
</style>
<style>${css}</style>
<style>${paCss}</style>
</head>
<body>
  <div data-slot="root">
    <div id="content" data-conversation-content data-kode-scene style="--kode-scene-image: url('/poster.svg')">
      <div data-conversation-scroll>
        <span data-slot="conversation.session" style="display: contents">
          <div id="views">Chat messages</div>
          <span id="bg-anchor" hidden></span>
        </span>
        <div id="composer-seat" data-composer-seat>
          <div id="input-overlay" data-slot="conversation.input.overlay">Composer</div>
        </div>
      </div>
      <div id="motion-layer" class="kode-scene-video" data-scene-mode="motion" aria-hidden="true">
        <video id="motion-video" muted autoplay loop playsinline preload="auto" poster="/poster.svg" data-playing="false"></video>
      </div>
      <div id="still-layer" class="kode-scene-video" data-scene-mode="still" aria-hidden="true">
        <video id="still-video" muted loop playsinline preload="metadata" poster="/poster.svg" data-frame-ready="true" data-playing="false"></video>
      </div>
    </div>
    <div class="kode-pa-page">
      <section id="pa-panel" class="kode-pa-chat-panel" data-kode-scene style="--kode-scene-image: url('/poster.svg')">
        <div id="pa-motion-layer" class="kode-scene-video kode-pa-scene-video" data-scene-mode="motion" aria-hidden="true">
          <video id="pa-motion-video" muted loop playsinline preload="metadata" poster="/poster.svg" data-frame-ready="true" data-playing="true"></video>
        </div>
        <div id="pa-still-layer" class="kode-scene-video kode-pa-scene-video" data-scene-mode="still" aria-hidden="true">
          <video id="pa-still-video" muted loop playsinline preload="metadata" poster="/poster.svg" data-frame-ready="true" data-playing="false"></video>
        </div>
      </section>
    </div>
  </div>
  <div data-document-portal>
    <div class="kode-settings-overlay">
      <div id="settings-mask" class="kode-settings-mask"></div>
    </div>
  </div>
</body>
</html>`)
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  let chrome, ws
  try {
    chrome = await launchHeadlessChrome({
      flags: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'], prefix: 'kode-wallpaper-motion-chrome-',
    })
    const cdpPort = chrome.port
    const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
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
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJs = async expression => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    await send('Page.enable')
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await evalJs(`new Promise(r => document.readyState === 'complete' ? r() : window.addEventListener('load', r, { once: true }))`)

    const report = await evalJs(`(async () => {
      const layer = document.getElementById('motion-layer')
      const video = document.getElementById('motion-video')
      const stillVideo = document.getElementById('still-video')
      const content = document.getElementById('content')
      const beforeReadyVisibility = getComputedStyle(layer).visibility
      const beforeReadyBgImage = getComputedStyle(layer).backgroundImage
      const beforeReadyVideoVisibility = getComputedStyle(video).visibility

      const hasRealVideo = ${JSON.stringify(hasRealVideo)}
      if (hasRealVideo) {
        video.addEventListener('loadedmetadata', () => { void video.play().catch(() => {}) })
        video.addEventListener('loadeddata', () => { video.setAttribute('data-frame-ready', 'true') })
        video.addEventListener('playing', () => {
          video.setAttribute('data-frame-ready', 'true')
          video.setAttribute('data-playing', 'true')
        })
        video.src = '/loop.mp4'
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('video play timeout; readyState=' + video.readyState + ' paused=' + video.paused)), 8000)
          const done = () => { clearTimeout(timer); resolve() }
          if (!video.paused && video.readyState >= 2) done()
          else video.addEventListener('playing', done, { once: true })
          void video.play().catch(() => {})
        })
      } else {
        video.setAttribute('data-frame-ready', 'true')
        video.setAttribute('data-playing', 'true')
      }

      const contentRect = content.getBoundingClientRect()
      const layerRect = layer.getBoundingClientRect()
      const stillLayer = document.getElementById('still-layer')
      const paMotionLayer = document.getElementById('pa-motion-layer')
      const paMotionVideo = document.getElementById('pa-motion-video')
      const paStillLayer = document.getElementById('pa-still-layer')
      const paStillVideo = document.getElementById('pa-still-video')
      const settingsMask = document.getElementById('settings-mask')
      const readThemeSnapshot = () => {
        const motionAfter = getComputedStyle(layer, '::after')
        const stillAfter = getComputedStyle(stillLayer, '::after')
        const paMotionAfter = getComputedStyle(paMotionLayer, '::after')
        const paStillAfter = getComputedStyle(paStillLayer, '::after')
        return {
          motionOpacity: parseFloat(getComputedStyle(video).opacity),
          motionFilter: getComputedStyle(video).filter,
          motionContain: getComputedStyle(video).contain,
          motionTransform: getComputedStyle(video).transform,
          motionScrim: motionAfter.backgroundImage,
          motionScrimColor: motionAfter.backgroundColor,
          motionScrimZ: motionAfter.zIndex,
          motionScrimPointerEvents: motionAfter.pointerEvents,
          stillOpacity: parseFloat(getComputedStyle(stillVideo).opacity),
          stillFilter: getComputedStyle(stillVideo).filter,
          stillScrimColor: stillAfter.backgroundColor,
          stillScrimZ: stillAfter.zIndex,
          paMotionBg: getComputedStyle(paMotionLayer).backgroundColor,
          paMotionZ: getComputedStyle(paMotionLayer).zIndex,
          paMotionOpacity: parseFloat(getComputedStyle(paMotionVideo).opacity),
          paMotionFilter: getComputedStyle(paMotionVideo).filter,
          paMotionScrim: paMotionAfter.backgroundImage,
          paMotionScrimColor: paMotionAfter.backgroundColor,
          paMotionScrimZ: paMotionAfter.zIndex,
          paStillOpacity: parseFloat(getComputedStyle(paStillVideo).opacity),
          paStillFilter: getComputedStyle(paStillVideo).filter,
          paStillScrimColor: paStillAfter.backgroundColor,
        }
      }

      // Portal settings mask sits directly under body > [data-document-portal], sibling of [data-slot="root"].
      const settingsMaskStillBackdrop = getComputedStyle(settingsMask).backdropFilter
      content.setAttribute('data-kode-scene-motion', '')
      document.body.setAttribute('data-kode-scene-motion', '')
      const settingsMaskMotionBackdrop = getComputedStyle(settingsMask).backdropFilter
      content.removeAttribute('data-kode-scene-motion')
      document.body.removeAttribute('data-kode-scene-motion')

      const lightStyle = {
        layerVisibility: getComputedStyle(layer).visibility,
        videoVisibility: getComputedStyle(video).visibility,
        layerZIndex: getComputedStyle(layer).zIndex,
        layerLeft: layerRect.left - contentRect.left,
        layerWidth: layerRect.width,
        layerMask: getComputedStyle(layer).maskImage || getComputedStyle(layer).webkitMaskImage,
        contentWidth: contentRect.width,
        contentIsolation: getComputedStyle(content).isolation,
        ...readThemeSnapshot(),
      }

      document.documentElement.setAttribute('data-kode-reading-mask', 'comfort')
      document.body.offsetHeight
      for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }
      const lightDimmedStyle = readThemeSnapshot()
      document.documentElement.removeAttribute('data-kode-reading-mask')
      document.body.offsetHeight
      for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }

      document.body.setAttribute('data-ds-dark-theme', '')
      document.body.offsetHeight
      for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }
      const darkStyle = readThemeSnapshot()

      // Simulate approval/ask-user takeover replacing conversation.composer and unmounting conversation.input.overlay
      const composerSeat = document.getElementById('composer-seat')
      composerSeat.innerHTML = '<div data-conversation-composer-overlay>Approval Prompt</div>'
      const afterTakeover = {
        inputOverlayPresent: Boolean(document.getElementById('input-overlay')),
        anchorStillConnected: document.getElementById('bg-anchor').isConnected,
        motionLayerStillConnected: layer.isConnected,
        videoStillPlaying: hasRealVideo ? !video.paused : video.getAttribute('data-playing') === 'true',
        dataPlaying: video.getAttribute('data-playing'),
        readyState: video.readyState,
      }

      return { beforeReadyVisibility, beforeReadyBgImage, beforeReadyVideoVisibility, settingsMaskStillBackdrop, settingsMaskMotionBackdrop, lightStyle, lightDimmedStyle, darkStyle, afterTakeover }
    })()`)

    const extractAlphas = cssValue => [...String(cssValue ?? '').matchAll(/(?:\/\s*([0-9.]+)\s*\)|rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\s*\))/g)]
      .map(m => Number(m[1] ?? m[2]))
    const extractSrgbStops = cssValue => [...String(cssValue ?? '').matchAll(/color\(srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\/\s*([0-9.]+)\)/g)]
      .map(m => [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])])

    // P2: body:has([data-kode-scene-motion]) downgrades .kode-settings-mask even across sibling [data-document-portal].
    assert.equal(report.settingsMaskStillBackdrop, 'blur(8px)', 'portal .kode-settings-mask applies 4-tier static blur(8px) when motion scene is inactive')
    assert.equal(report.settingsMaskMotionBackdrop, 'none', 'portal .kode-settings-mask under body > [data-document-portal] downgrades backdrop-filter:none when [data-kode-scene-motion] is active')

    // P3: PA cockpit inherits --kode-scene-base: var(--pa-canvas) into .kode-pa-scene-video & ::after scrim (distinct from --dsw-alias-bg-base).
    assert.equal(report.lightStyle.paMotionOpacity, 1, 'PA motion <video> stays strictly opacity:1')
    assert.equal(report.lightStyle.paMotionFilter, 'none', 'PA motion <video> stays strictly filter:none')
    assert.equal(report.lightStyle.paStillOpacity, 1, 'PA still <video> stays strictly opacity:1')
    assert.equal(report.lightStyle.paStillFilter, 'none', 'PA still <video> stays strictly filter:none')
    assert.equal(report.lightStyle.paMotionZ, '0', 'PA scene video stacks at z-index:0 inside PA chat panel')
    assert.equal(report.lightStyle.paMotionScrimZ, '1', 'PA scene ::after scrim sits above PA <video>')
    assert.equal(report.lightStyle.paMotionBg, 'rgb(244, 246, 250)', 'PA light video backdrop inherits --pa-canvas instead of --dsw-alias-bg-base')
    assert.equal(report.darkStyle.paMotionBg, 'rgb(16, 20, 32)', 'PA dark video backdrop inherits --pa-canvas instead of --dsw-alias-bg-base')
    const paLightStill = extractSrgbStops(report.lightStyle.paStillScrimColor)[0]
    assert.ok(paLightStill, `parsed PA light still scrim sRGB color: ${report.lightStyle.paStillScrimColor}`)
    assert.ok(Math.abs(paLightStill[0] - 244 / 255) < 0.01 && Math.abs(paLightStill[2] - 250 / 255) < 0.01 && Math.abs(paLightStill[3] - 0.84) < 0.02,
      `PA light still ::after scrim uses --pa-canvas (244,246,250) at balanced 0.84 alpha (got ${report.lightStyle.paStillScrimColor})`)
    assert.equal(report.lightStyle.paMotionScrim, 'none', 'PA light motion scrim uses uniform background-color with no 90deg corridor gradient')
    const paLightMotionColor = extractSrgbStops(report.lightStyle.paMotionScrimColor)[0]
    assert.ok(paLightMotionColor && Math.abs(paLightMotionColor[0] - 244 / 255) < 0.01 && Math.abs(paLightMotionColor[3] - 0.84) < 0.02,
      `PA light motion ::after scrim uses --pa-canvas at uniform balanced 0.84 alpha (got ${report.lightStyle.paMotionScrimColor})`)
    assert.equal(report.darkStyle.paMotionScrim, 'none', 'PA dark motion scrim uses uniform background-color with no 90deg corridor gradient')
    const paDarkMotionColor = extractSrgbStops(report.darkStyle.paMotionScrimColor)[0]
    assert.ok(paDarkMotionColor && Math.abs(paDarkMotionColor[0] - 16 / 255) < 0.01 && Math.abs(paDarkMotionColor[2] - 32 / 255) < 0.01 && Math.abs(paDarkMotionColor[3] - 0.82) < 0.02,
      `PA dark motion ::after scrim uses --pa-canvas (16,20,32) at uniform balanced 0.82 alpha (got ${report.darkStyle.paMotionScrimColor})`)

    assert.equal(report.beforeReadyVisibility, 'visible', 'scene layer stays visible at frame 0 so static --kode-scene-image + motion scrim show immediately')
    assert.match(report.beforeReadyBgImage, /poster\.svg/, 'scene layer paints static --kode-scene-image before first video frame is ready')
    assert.equal(report.beforeReadyVideoVisibility, 'hidden', 'unready <video> stays hidden until data-frame-ready / data-playing')
    assert.equal(report.lightStyle.layerVisibility, 'visible', 'scene layer remains visible once data-frame-ready / data-playing is set')
    assert.equal(report.lightStyle.videoVisibility, 'visible', '<video> reveals immediately once data-frame-ready / data-playing is set')
    assert.equal(report.lightStyle.layerZIndex, '-1')
    assert.equal(report.lightStyle.contentIsolation, 'isolate')
    assert.equal(report.lightStyle.contentWidth, 1400)
    assert.equal(report.lightStyle.layerLeft, 0,
      `motion layer starts at the left edge of [data-conversation-content] (got ${report.lightStyle.layerLeft})`)
    assert.equal(report.lightStyle.layerWidth, report.lightStyle.contentWidth,
      `motion layer covers 100% of [data-conversation-content] width (got ${report.lightStyle.layerWidth} of ${report.lightStyle.contentWidth})`)
    assert.equal(report.lightStyle.layerMask, 'none', 'motion layer has no side-feather mask')

    // Hardware overlay contract: <video> itself strictly stays opacity: 1 and filter: none in both still and motion modes.
    assert.equal(report.lightStyle.stillOpacity, 1, `still <video> stays strictly opacity:1 (got ${report.lightStyle.stillOpacity})`)
    assert.equal(report.lightStyle.stillFilter, 'none', 'still <video> stays strictly filter:none')
    assert.equal(report.lightStyle.motionOpacity, 1, `light motion <video> stays strictly opacity:1 (got ${report.lightStyle.motionOpacity})`)
    assert.equal(report.lightStyle.motionFilter, 'none', 'motion video avoids per-frame CSS filter to stay on hardware video overlay')
    assert.equal(report.lightStyle.motionContain, 'strict', 'motion video isolates layout/paint via contain: strict')
    assert.notEqual(report.lightStyle.motionTransform, 'none', 'motion video promotes dedicated compositor layer via translateZ(0)')

    // Independent uniform ::after scrim handles dimming & readability in light mode (Direction B balanced 0.84).
    assert.equal(report.lightStyle.stillScrimZ, '1', 'still ::after scrim sits above <video>')
    const lightStillAlpha = extractAlphas(report.lightStyle.stillScrimColor)[0]
    assert.ok(Math.abs(lightStillAlpha - 0.84) < 0.02, `light still ::after scrim holds uniform balanced 0.84 alpha (got ${lightStillAlpha} from ${report.lightStyle.stillScrimColor})`)

    assert.equal(report.lightStyle.motionScrimZ, '1', 'motion ::after scrim sits above <video>')
    assert.equal(report.lightStyle.motionScrimPointerEvents, 'none', 'motion ::after scrim never intercepts pointer events')
    assert.equal(report.lightStyle.motionScrim, 'none', 'light mode uses uniform background-color scrim with no 90deg corridor gradient')
    const lightMotionAlpha = extractAlphas(report.lightStyle.motionScrimColor)[0]
    assert.ok(Math.abs(lightMotionAlpha - 0.84) < 0.02, `light motion uniform scrim ~0.84 (got ${lightMotionAlpha})`)

    // Switching data-kode-reading-mask="comfort" deepens the uniform ::after scrim to 0.90 without touching <video> opacity/filter.
    assert.equal(report.lightDimmedStyle.motionOpacity, 1, 'motion <video> stays opacity:1 when reading-mask changes')
    assert.equal(report.lightDimmedStyle.stillOpacity, 1, 'still <video> stays opacity:1 when reading-mask changes')
    const dimmedStillAlpha = extractAlphas(report.lightDimmedStyle.stillScrimColor)[0]
    assert.ok(Math.abs(dimmedStillAlpha - 0.90) < 0.02, `still ::after scrim responds to comfort preset 0.90 (got ${dimmedStillAlpha})`)
    const dimmedMotionAlpha = extractAlphas(report.lightDimmedStyle.motionScrimColor)[0]
    assert.ok(Math.abs(dimmedMotionAlpha - 0.90) < 0.02, `motion ::after scrim deepens to comfort preset 0.90 (got ${dimmedMotionAlpha})`)

    // Dark mode preserves <video> opacity:1 / filter:none and applies dark uniform balanced 0.82 readability scrim.
    assert.equal(report.darkStyle.motionOpacity, 1, `dark motion <video> stays strictly opacity:1 (got ${report.darkStyle.motionOpacity})`)
    assert.equal(report.darkStyle.motionFilter, 'none', 'dark motion <video> stays strictly filter:none')
    assert.equal(report.darkStyle.stillOpacity, 1, `dark still <video> stays strictly opacity:1 (got ${report.darkStyle.stillOpacity})`)
    assert.equal(report.darkStyle.motionScrim, 'none', 'dark mode uses uniform background-color scrim with no 90deg corridor gradient')
    const darkMotionAlpha = extractAlphas(report.darkStyle.motionScrimColor)[0]
    assert.ok(Math.abs(darkMotionAlpha - 0.82) < 0.02, `dark motion uniform scrim ~0.82 (got ${darkMotionAlpha})`)

    assert.equal(report.afterTakeover.inputOverlayPresent, false, 'composer takeover unmounted conversation.input.overlay')
    assert.equal(report.afterTakeover.anchorStillConnected, true, 'conversation.session background anchor survives composer takeover')
    assert.equal(report.afterTakeover.motionLayerStillConnected, true, 'portaled .kode-scene-video survives composer takeover')
    assert.equal(report.afterTakeover.dataPlaying, 'true')
    assert.equal(report.afterTakeover.videoStillPlaying, true, 'video keeps playing without interruption across approval takeover')
    if (hasRealVideo) assert.ok(report.afterTakeover.readyState >= 2, `real H.264 MP4 reached readyState=${report.afterTakeover.readyState}`)
  } finally {
    try { ws?.close() } catch {}
    await chrome?.close()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('session avatar hint LRU caps at 64 entries, isolates by host+sessionId, refreshes recency, and supports overwrite/clear', () => {
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const scope = {
    Date,
    transport: null,
    React: { Fragment: 'fragment' },
    h: () => null,
    createPortal: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useCallback: fn => fn,
  }
  vm.runInNewContext(bgSlice, scope)

  for (let i = 0; i < 70; i++) {
    scope.setSessionAvatarHint('local', `s-${i}`, `gallery/avatar-${i}`)
  }
  assert.equal(scope.getSessionAvatarHint('local', 's-0'), null, 'oldest evicted beyond LRU cap 64')
  assert.equal(scope.getSessionAvatarHint('local', 's-5'), null, 'first 6 entries evicted')
  assert.equal(scope.getSessionAvatarHint('local', 's-6')?.avatarId, 'gallery/avatar-6', 'entry 6 retained and promoted on get')

  // Inserting one more evicts s-7 (now LRU), preserving s-6 which was just accessed.
  scope.setSessionAvatarHint('local', 's-70', 'gallery/avatar-70')
  assert.equal(scope.getSessionAvatarHint('local', 's-6')?.avatarId, 'gallery/avatar-6', 'LRU recency refresh preserves s-6')
  assert.equal(scope.getSessionAvatarHint('local', 's-7'), null, 's-7 evicted as least recently used')

  // Host + sessionId isolation.
  scope.setSessionAvatarHint('local', 'shared-id', 'gallery/local-art')
  scope.setSessionAvatarHint('ssh:dev', 'shared-id', 'gallery/remote-art')
  assert.equal(scope.getSessionAvatarHint('local', 'shared-id')?.avatarId, 'gallery/local-art')
  assert.equal(scope.getSessionAvatarHint('ssh:dev', 'shared-id')?.avatarId, 'gallery/remote-art')

  // Overwrite and explicit clear.
  scope.setSessionAvatarHint('local', 'shared-id', 'gallery/updated-art')
  assert.equal(scope.getSessionAvatarHint('local', 'shared-id')?.avatarId, 'gallery/updated-art')
  scope.clearSessionAvatarHint('local', 'shared-id')
  assert.equal(scope.getSessionAvatarHint('local', 'shared-id'), null)
  assert.equal(scope.getSessionAvatarHint('ssh:dev', 'shared-id')?.avatarId, 'gallery/remote-art', 'clearing local does not affect remote host key')

  // Setting null without partnerMain clears the hint.
  scope.setSessionAvatarHint('ssh:dev', 'shared-id', null)
  assert.equal(scope.getSessionAvatarHint('ssh:dev', 'shared-id'), null)
})

test('workspace-sidebar extracts avatarId by precedence and propagates hints across local, saved: remap, and remote SSH navigation before switchHost', async () => {
  const sidebarSource = await readFile(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const ruleNormSlice = modelSource.slice(
    modelSource.indexOf('  function normalizeModelForAvatarRules('),
    modelSource.indexOf('  let avatarRulesState ='),
  )
  const ruleResolveSlice = modelSource.slice(
    modelSource.indexOf('  function avatarArtworkById('),
    modelSource.indexOf('  function avatarRulePreviewProfile('),
  )
  const helperStart = sidebarSource.indexOf('  function resolveSidebarSessionAvatarHint(')
  const helperEnd = sidebarSource.indexOf('  function FederatedWorkspaceBrowser(', helperStart)
  const navStart = sidebarSource.indexOf('    const nativeRefreshes = new Map()')
  const navEnd = sidebarSource.indexOf('    const resumeRows = resumeCandidates(', navStart)
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'sidebar hint helpers exist')
  assert.ok(navStart > 0 && navEnd > navStart, 'sidebar open/navigate block exists')

  const rules = [
    { id: 'r-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
  ]
  const events = []
  let openCalls = []
  let hostAtSwitch = null
  let hintAtSwitch = null
  let hintAtOpen = null
  const scope = {
    Date,
    Math,
    performance: { now: () => 1000 },
    setTimeout,
    clearTimeout,
    React: { Fragment: 'fragment' },
    h: () => null,
    createPortal: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useCallback: fn => fn,
    transport: null,
    avatarSnapshot: { avatars: [{ id: 'gallery/DeepSeek娘', background: '/ds.webp' }], loaded: true },
    avatarRulesState: { rules, loaded: true },
    botsSnapshot: { data: { bots: [{ id: 'bot-1', avatar: 'gallery/立华奏', main_session_id: 's-partner' }] } },
    bots: { data: { bots: [{ id: 'bot-1', avatar: 'gallery/立华奏', main_session_id: 's-partner' }] } },
    currentHost: 'local',
    source: { byId: { 's-live': { id: 's-live', agentAvailable: true } } },
    merged: {
      routes: new Map([
        ['kode-host:ssh-1/s-remote', { hostId: 'ssh-1', id: 's-remote' }],
        ['saved:legacy-1', { hostId: 'local', id: 'saved:legacy-1' }],
      ]),
      sessions: {
        byId: {
          's-live': { id: 's-live', agent: { id: 'codex', type: 'codex', avatar: { id: 'gallery/RowAvatar' } } },
          'saved:legacy-1': { id: 'saved:legacy-1', agent: { id: 'tcodex', type: 'codex', avatar: { id: null } }, model: 'deepseek-v4.1-flash' },
          'kode-host:ssh-1/s-remote': { id: 'kode-host:ssh-1/s-remote', avatar_id: 'gallery/ExplicitRemote', agent: { id: 'claude', type: 'claude', avatar: { id: 'gallery/RowIgnored' } } },
        },
      },
    },
    data: {
      current: 'local',
      hosts: [
        { id: 'local', sessions: [{ id: 'saved:legacy-1', agent: { id: 'tcodex', type: 'codex', avatar: { id: null } }, model: 'deepseek-v4.1-flash' }] },
        { id: 'ssh-1', sessions: [{ id: 's-remote', avatar_id: 'gallery/ExplicitRemote', agent: { id: 'claude', type: 'claude', avatar: { id: 'gallery/RowIgnored' } } }] },
      ],
    },
    avatarContext: { get: () => undefined },
    opening: { current: false },
    sessionOpening: { set() {} },
    setBusy() {},
    setError() {},
    notify() {},
    showShared() {},
    kodeEmbedded: () => false,
    kodeT: text => text,
    refreshWorkspaceDirectory() {},
    nativeSessionRequest: async () => ({ sessionId: 's-native-new' }),
    projectCall: async body => {
      events.push(['projectCall', body.action, body.sessionId])
      return { sessionId: 's-imported-real', hostId: 'local' }
    },
    switchHost: async (hostId, target) => {
      hostAtSwitch = hostId
      hintAtSwitch = scope.getSessionAvatarHint(hostId, target.sessionId)
      events.push(['switchHost', hostId, target.sessionId, Object.hasOwn(target, 'avatarHint')])
    },
    props: {
      open: id => {
        hintAtOpen = scope.getSessionAvatarHint('local', id)
        openCalls.push(id)
      },
    },
  }
  vm.runInNewContext([
    ruleNormSlice,
    ruleResolveSlice,
    bgSlice,
    sidebarSource.slice(helperStart, helperEnd),
    sidebarSource.slice(navStart, navEnd),
    'globalThis.__open = open; globalThis.__navigate = navigate',
  ].join('\n'), scope)

  // 1. Precedence check: explicit session override > bot.avatar > row.agent.avatar.id > avatarRules
  assert.equal(
    scope.resolveSidebarSessionAvatarHint({
      hostId: 'local',
      sessionId: 's-partner',
      row: { id: 's-partner', avatar_id: 'gallery/ExplicitWin', agent: { avatar: { id: 'gallery/RowLose' } } },
    }).avatarId,
    'gallery/ExplicitWin',
    'explicit session override beats bot.avatar and row.agent.avatar.id',
  )
  assert.equal(
    scope.resolveSidebarSessionAvatarHint({
      hostId: 'local',
      sessionId: 's-partner',
      row: { id: 's-partner', agent: { avatar: { id: 'gallery/RowLose' } } },
    }).avatarId,
    'gallery/立华奏',
    'bot.avatar beats row.agent.avatar.id for partner main',
  )
  const pendingPartner = scope.resolveSidebarSessionAvatarHint({
    hostId: 'local',
    sessionId: 's-partner-no-avatar',
    bot: { id: 'bot-2', main_session_id: 's-partner-no-avatar', avatar: null },
    row: { id: 's-partner-no-avatar', agent: { avatar: { id: 'gallery/DefaultAgent' } } },
  })
  assert.equal(pendingPartner.partnerMain, true)
  assert.equal(pendingPartner.avatarId, null, 'partner main with pending/null bot.avatar does not leak default agent avatar')
  assert.equal(
    scope.resolveSidebarSessionAvatarHint({
      hostId: 'local',
      sessionId: 's-row-only',
      row: { id: 's-row-only', agent: { avatar: { id: 'gallery/RowWin' } }, model: 'deepseek-v4.1-flash' },
    }).avatarId,
    'gallery/RowWin',
    'row.agent.avatar.id beats avatarRules',
  )
  assert.equal(
    scope.resolveSidebarSessionAvatarHint({
      hostId: 'local',
      sessionId: 's-rule-only',
      row: { id: 's-rule-only', agent: { id: 'tcodex', type: 'codex', avatar: { id: null } }, model: 'deepseek-v4.1-flash' },
    }).avatarId,
    'gallery/DeepSeek娘',
    'avatarRules fills hint when row.agent.avatar.id is null',
  )

  // 2. Local live open seeds hint synchronously before props.open(id)
  scope.__open('s-live')
  assert.deepEqual(openCalls, ['s-live'])
  assert.equal(hintAtOpen?.avatarId, 'gallery/RowAvatar', 'hint populated before synchronous props.open')

  // 3. saved: session remaps hint from saved:legacy-1 -> s-imported-real BEFORE switchHost
  scope.__open('saved:legacy-1')
  await settle(); await settle()
  assert.equal(hostAtSwitch, 'local')
  assert.equal(hintAtSwitch?.avatarId, 'gallery/DeepSeek娘', 'saved session avatarRules hint remapped onto imported sessionId before switchHost')
  assert.equal(scope.getSessionAvatarHint('local', 'saved:legacy-1'), null, 'stale saved: key cleaned up after remap')
  assert.equal(events.at(-1)[3], false, 'internal avatarHint property is stripped from switchHost target')

  // 4. Remote SSH routed session seeds hint under ssh-1 before switchHost
  scope.__open('kode-host:ssh-1/s-remote')
  await settle(); await settle()
  assert.equal(hostAtSwitch, 'ssh-1')
  assert.equal(hintAtSwitch?.avatarId, 'gallery/ExplicitRemote', 'remote SSH session hint populated under remote host key before switchHost')
})

test('ConversationBackground accelerates restored/remote mount via hint, reuses <BackgroundVideo> on same URL, corrects/clears on authoritative change, and prevents partner main double video load', () => {
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const avatars = [
    { id: 'gallery/立华奏', name: '立华奏', background: '/kanade.webp', backgroundVideo: '/kanade.mp4' },
    { id: 'gallery/DeepSeek娘', name: 'DeepSeek娘', background: '/ds.webp', backgroundVideo: '/ds.mp4' },
    { id: 'gallery/Gemini娘', name: 'Gemini娘', background: '/gem.webp', backgroundVideo: '/gem.mp4' },
    { id: 'gallery/Claude娘', name: 'Claude娘', background: '/claude.webp', backgroundVideo: '/claude.mp4' },
  ]

  function mountScene(initialState) {
    const state = {
      sessionId: 's-1',
      host: 'local',
      transportHost: null,
      display: 'motion',
      data: undefined,
      directory: { current: 'local', hosts: [] },
      roster: null,
      avatarRules: { rules: [], loaded: false },
      treeLinks: [],
      libraryLoaded: true,
      ...initialState,
    }
    const hooks = createHookRunner()
    const styleProps = new Map()
    const attrs = new Map()
    const rootEl = {
      style: { setProperty: (k, v) => styleProps.set(k, v), removeProperty: k => styleProps.delete(k) },
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
    }
    const portals = []
    let nowMs = 100
    const scope = {
      Date,
      Math,
      performance: { now: () => nowMs },
      React: { Fragment: 'fragment' },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useCallback: hooks.useCallback,
      transport: state.transportHost ? { current: state.transportHost, path: url => url } : null,
      BackgroundVideo: 'BackgroundVideo',
      useDirectory: () => ({ data: state.data }),
      useAvatarLibrary: () => ({ loaded: state.libraryLoaded, avatars }),
      useBackgroundPreference: () => [state.display, () => {}],
      useWorkspaceDirectory: () => state.directory,
      useBotsData: () => state.roster,
      useAvatarRules: () => state.avatarRules,
      useSessionTreeLinks: () => state.treeLinks,
      botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid),
    }
    vm.runInNewContext(bgSlice, scope)

    const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
    let attached = false
    const render = () => {
      portals.length = 0
      hooks.resetCursor()
      const tree = scope.ConversationBackground({ sessionId: state.sessionId, sessions })
      if (!attached) {
        attached = true
        tree.children[0].props.ref({ closest: selector => selector === '[data-conversation-content]' ? rootEl : null })
        portals.length = 0
        hooks.resetCursor()
        scope.ConversationBackground({ sessionId: state.sessionId, sessions })
      }
      const videoNode = portals[0] ? flatten(portals[0].node).find(n => n.type === 'BackgroundVideo') : null
      return {
        videoKey: videoNode?.props?.key ?? null,
        videoSrc: videoNode?.props?.src ?? null,
        poster: videoNode?.props?.poster ?? null,
        sceneImage: styleProps.get('--kode-scene-image') ?? null,
        hasSceneAttr: attrs.has('data-kode-scene'),
      }
    }
    return { scope, state, render, advance: ms => { nowMs += ms }, cleanup: () => hooks.cleanup() }
  }

  // A. Restored / remote session mounts immediately via hint without waiting for useDirectory / workspaceDirectory / bots / avatarRules
  const remoteMount = mountScene({
    sessionId: 's-remote-42',
    transportHost: 'ssh-dev',
    directory: { current: 'local', hosts: [] }, // workspaceDirectory still lags on 'local'
  })
  remoteMount.scope.setSessionAvatarHint('ssh-dev', 's-remote-42', 'gallery/DeepSeek娘')
  let snap = remoteMount.render()
  assert.equal(snap.videoSrc, '/ds.mp4', 'remote session mounts video immediately via hint using transport.current without waiting for useDirectory')
  assert.equal(snap.videoKey, '/ds.mp4')
  const srcSetCountBefore = remoteMount.scope.getWallpaperTimings().filter(e => e.stage === 'video-src-set').length
  assert.equal(srcSetCountBefore, 1)

  // Authoritative useDirectory arrives with the SAME avatar -> keeps same key/src, no duplicate video-src-set
  remoteMount.advance(150)
  remoteMount.state.data = { currentProfile: { id: 'tcodex', avatar: { id: 'gallery/DeepSeek娘' } } }
  remoteMount.state.avatarRules = { rules: [], loaded: true }
  snap = remoteMount.render()
  assert.equal(snap.videoSrc, '/ds.mp4')
  assert.equal(snap.videoKey, '/ds.mp4')
  assert.equal(
    remoteMount.scope.getWallpaperTimings().filter(e => e.stage === 'video-src-set').length,
    1,
    'identical authoritative URL does not remount video or re-emit video-src-set',
  )

  // Authoritative data arrives with a DIFFERENT avatar -> switches immediately and corrects hint
  remoteMount.advance(100)
  remoteMount.state.data = { currentProfile: { id: 'antigravity', avatar: { id: 'gallery/Gemini娘' } } }
  snap = remoteMount.render()
  assert.equal(snap.videoSrc, '/gem.mp4', 'authoritative avatar overrides stale hint')
  assert.equal(remoteMount.scope.getSessionAvatarHint('ssh-dev', 's-remote-42')?.avatarId, 'gallery/Gemini娘', 'hint updated to authoritative value')

  // Authoritative data settles with NO avatar -> clears wallpaper and removes stale hint
  remoteMount.state.data = { currentProfile: { id: 'claude', avatar: { id: null } } }
  snap = remoteMount.render()
  assert.equal(snap.videoSrc, null, 'authoritative null clears hinted video')
  assert.equal(remoteMount.scope.getSessionAvatarHint('ssh-dev', 's-remote-42'), null, 'stale hint cleared when authoritative resolves to null')
  remoteMount.cleanup()

  // B. Partner main with known hint: useDirectory arrives BEFORE bots with default agent avatar -> never flashes default agent video
  const partnerKnown = mountScene({ sessionId: 's-kanade-main' })
  partnerKnown.scope.setSessionAvatarHint('local', 's-kanade-main', 'gallery/立华奏', { partnerMain: true, botId: 'bot-k' })
  partnerKnown.state.data = { currentProfile: { id: 'claude', avatar: { id: 'gallery/Claude娘' } } }
  partnerKnown.state.roster = null
  snap = partnerKnown.render()
  assert.equal(snap.videoSrc, '/kanade.mp4', 'partner main hint blocks default agent video flash while bots is loading')

  partnerKnown.state.roster = { bots: [{ id: 'bot-k', main_session_id: 's-kanade-main', avatar: 'gallery/立华奏' }] }
  snap = partnerKnown.render()
  assert.equal(snap.videoSrc, '/kanade.mp4')
  assert.equal(
    partnerKnown.scope.getWallpaperTimings().filter(e => e.stage === 'video-src-set').length,
    1,
    'partner main triggers only one video-src-set with zero double load',
  )
  partnerKnown.cleanup()

  // C. Partner main with pending bot.avatar (avatarId: null, partnerMain: true) -> defers default agent video until bots settles
  const partnerPending = mountScene({ sessionId: 's-kanade-pending' })
  partnerPending.scope.setSessionAvatarHint('local', 's-kanade-pending', null, { partnerMain: true, botId: 'bot-k' })
  partnerPending.state.data = { currentProfile: { id: 'claude', avatar: { id: 'gallery/Claude娘' } } }
  partnerPending.state.roster = { bots: [], partial: true }
  snap = partnerPending.render()
  assert.equal(snap.videoSrc, null, 'defers mounting default agent video while partner roster is still partial')

  partnerPending.state.roster = { bots: [{ id: 'bot-k', main_session_id: 's-kanade-pending', avatar: 'gallery/立华奏' }], partial: false }
  snap = partnerPending.render()
  assert.equal(snap.videoSrc, '/kanade.mp4', 'mounts partner video once roster settles')
  assert.equal(partnerPending.scope.getWallpaperTimings().filter(e => e.stage === 'video-src-set').length, 1)
  partnerPending.cleanup()
})

test('wallpaper timing records all 7 sanitized stages, caps buffer at 64, forwards safely to kodeDesktop, and leaks zero paths/tokens/queries/sessionIds', async () => {
  const fullSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
  )

  const secretSessionId = 'sess-secret-plaintext-998877'
  const secretHost = 'ssh:10.88.99.100/home/alice'
  const secretVideoUrl = '/api/kode/avatars/background?avatar=gallery%2Fsecret-girl&token=tok_live_secret_12345&v=99-1'
  const secretPosterUrl = '/api/kode/avatars/background?avatar=gallery%2Fsecret-girl&token=tok_live_secret_12345&v=99-2'

  let nowMs = 500
  const forwarded = []
  let playAttempt = 0
  const videoEl = {
    readyState: 1,
    paused: true,
    ended: false,
    muted: false,
    error: null,
    play() {
      playAttempt += 1
      if (playAttempt === 1) {
        const err = new Error('failed at /Users/alice/private/bg.mp4?token=tok_live_secret_12345')
        err.name = 'CustomLeakyError'
        return Promise.reject(err)
      }
      this.paused = false
      return Promise.resolve()
    },
    pause() { this.paused = true },
  }
  const bgHooks = createHookRunner()
  const videoHooks = createHookRunner()
  const styleProps = new Map()
  const attrs = new Map()
  const rootEl = {
    style: { setProperty: (k, v) => styleProps.set(k, v), removeProperty: k => styleProps.delete(k) },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  }
  const portals = []
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }

  const makeScope = (withDesktop) => {
    const scope = {
      Date,
      Math,
      performance: {
        now: () => nowMs,
        getEntriesByName: name => name === secretVideoUrl ? [{ transferSize: 0, decodedBodySize: 1024, duration: 5 }] : [],
      },
      window: {
        matchMedia: () => reduced,
        addEventListener() {},
        removeEventListener() {},
        ...(withDesktop ? { kodeDesktop: { reportWallpaperTiming: entry => forwarded.push(entry) } } : {}),
      },
      document: {
        hidden: false,
        hasFocus: () => true,
        documentElement: { hasAttribute: () => false },
        addEventListener() {},
        removeEventListener() {},
      },
      navigator: {},
      React: {
        Fragment: 'fragment',
        useRef: initial => { const r = videoHooks.useRef(initial); if (r.current === null) r.current = videoEl; return r },
      },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
      useState: bgHooks.useState,
      useEffect: bgHooks.useEffect,
      useCallback: bgHooks.useCallback,
      transport: { current: secretHost, path: url => url },
      useDirectory: () => ({ data: undefined }),
      useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/secret-girl', background: secretPosterUrl, backgroundVideo: secretVideoUrl }] }),
      useBackgroundPreference: () => ['motion', () => {}],
      useWorkspaceDirectory: () => ({ current: secretHost, hosts: [] }),
      useBotsData: () => null,
      useAvatarRules: () => ({ rules: [], loaded: false }),
      useSessionTreeLinks: () => [],
      botOfSession: () => undefined,
    }
    vm.runInNewContext(fullSlice, scope)
    return scope
  }

  const scope = makeScope(true)
  scope.setSessionAvatarHint(secretHost, secretSessionId, 'gallery/secret-girl')
  scope.markWallpaperSessionOpened(secretHost, secretSessionId, { hintUsed: true })
  nowMs += 12

  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
  bgHooks.resetCursor()
  const first = scope.ConversationBackground({ sessionId: secretSessionId, sessions })
  first.children[0].props.ref({ closest: selector => selector === '[data-conversation-content]' ? rootEl : null })
  nowMs += 8
  portals.length = 0
  bgHooks.resetCursor()
  scope.ConversationBackground({ sessionId: secretSessionId, sessions })
  const bgVideoVNode = flatten(portals[0].node).find(n => n.type === scope.BackgroundVideo)
  assert.ok(bgVideoVNode, 'mounted BackgroundVideo with onTiming callback')

  // Render BackgroundVideo with its own hook cursor to fire play-error, loadeddata, canplay, playing
  scope.useState = videoHooks.useState
  scope.useEffect = videoHooks.useEffect
  videoHooks.resetCursor()
  const videoVNode = scope.BackgroundVideo(bgVideoVNode.props)
  const videoProps = videoVNode.props
  await settle() // readyState=1 waits for loadeddata without premature play()

  nowMs += 15
  videoEl.readyState = 3
  videoProps.onLoadedData()
  await settle() // triggers playAttempt #1 -> CustomLeakyError -> sanitized video-error
  nowMs += 5
  videoProps.onCanPlay()
  await settle()
  nowMs += 4
  videoProps.onPlaying()

  const timings = scope.getWallpaperTimings()
  const stages = timings.map(e => e.stage)
  for (const expected of ['session-opened', 'avatar-library-ready', 'video-src-set', 'video-error', 'loadeddata', 'canplay', 'playing']) {
    assert.ok(stages.includes(expected), `recorded timing stage ${expected} (got ${stages.join(', ')})`)
  }
  assert.equal(forwarded.length, timings.length, 'forwarded all sanitized events to window.kodeDesktop.reportWallpaperTiming')
  assert.ok(timings.every(e => typeof e.elapsedMs === 'number' && e.elapsedMs >= 0))
  assert.equal(timings.find(e => e.stage === 'loadeddata')?.cacheLikely, true, 'detects cacheLikely from Resource Timing without recording URL')
  assert.equal(timings.find(e => e.stage === 'playing')?.hintUsed, true)
  assert.equal(timings.find(e => e.stage === 'session-opened')?.hostKind, 'remote')
  assert.equal(timings.find(e => e.stage === 'video-error')?.errorKind, 'PlayError', 'sanitizes unknown leaky error name/message to PlayError')

  const serialized = JSON.stringify(timings)
  for (const forbidden of [secretSessionId, 'tok_live_secret_12345', '/Users/alice', 'secret-girl', '10.88.99.100', 'avatar=', '?']) {
    assert.equal(serialized.includes(forbidden), false, `timing payload must never contain ${forbidden}`)
  }

  // Bounded ring buffer (<= 64 entries)
  for (let i = 0; i < 80; i++) {
    nowMs += 100
    scope.markWallpaperSessionOpened('local', `burst-${i}`, { hintUsed: false, force: true })
  }
  assert.equal(scope.__kodeWallpaperTiming.length, 64, 'globalThis.__kodeWallpaperTiming is bounded to <= 64 entries')

  // Works cleanly without window.kodeDesktop (non-Electron browser / unit test mode)
  bgHooks.cleanup()
  videoHooks.cleanup()
  const browserScope = makeScope(false)
  assert.doesNotThrow(() => {
    browserScope.markWallpaperSessionOpened('local', 'browser-sess', { hintUsed: false })
  })
  assert.equal(browserScope.getWallpaperTimings().length, 1)
})

test('ConversationBackground wires throttled onFailure avatar catalog refresh for stale video URL recovery', () => {
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const hooks = createHookRunner()
  const portals = []
  const attrs = new Map()
  const styleProps = new Map()
  const rootEl = {
    style: { setProperty: (k, v) => styleProps.set(k, v), removeProperty: k => styleProps.delete(k) },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  }
  const loadCalls = []
  let now = 1_000_000
  const scope = {
    Date: { now: () => now },
    React: { Fragment: 'fragment' },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useCallback: hooks.useCallback,
    transport: null,
    BackgroundVideo: 'BackgroundVideo',
    loadAvatars: opts => { loadCalls.push({ force: Boolean(opts?.force) }); return Promise.resolve({ loaded: true, avatars: [] }) },
    useDirectory: () => ({ data: { currentProfile: { id: 'claude', avatar: { id: 'gallery/kanade' } } } }),
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/kanade', background: '/k.webp', backgroundVideo: '/k.mp4?v=stale' }] }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  Object.assign(scope, new Function('globalThis', ...Object.keys(scope), `${bgSlice}\nreturn { ConversationBackground }`)(scope, ...Object.values(scope)))

  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
  hooks.resetCursor()
  const first = scope.ConversationBackground({ sessionId: 's-stale', sessions })
  first.children[0].props.ref({ closest: selector => selector === '[data-conversation-content]' ? rootEl : null })
  portals.length = 0
  hooks.resetCursor()
  scope.ConversationBackground({ sessionId: 's-stale', sessions })

  const videoNode = flatten(portals[0].node).find(n => n.type === 'BackgroundVideo')
  assert.equal(typeof videoNode?.props?.onFailure, 'function', 'ConversationBackground passes onFailure callback to BackgroundVideo')

  // First video failure forces catalog refresh.
  videoNode.props.onFailure()
  assert.deepEqual(loadCalls, [{ force: true }])

  // Repeated failures for the same URL within 30s cooldown are throttled.
  now += 10_000
  videoNode.props.onFailure()
  assert.equal(loadCalls.length, 1, 'throttles repeated failures for same URL within 30s cooldown')

  // After 30s cooldown expires, failure triggers a fresh catalog check again.
  now += 25_000
  videoNode.props.onFailure()
  assert.equal(loadCalls.length, 2, 'allows catalog refresh again once cooldown elapses')
  hooks.cleanup()
})

test('ConversationBackground resolves single scene root on first render via layout effect, switches displayedBackground immediately across sessions without decode-queue blocking, and avoids flash-clearing --kode-scene-image', async () => {
  const bgSlice = appearanceSource.slice(appearanceSource.indexOf('  function localArtworkUrl('))
  const hooks = createHookRunner()
  const styleOps = []
  const styleProps = new Map()
  const attrs = new Map()
  const rootEl = {
    style: {
      setProperty: (k, v) => { styleOps.push(['set', k, v]); styleProps.set(k, v) },
      removeProperty: k => { styleOps.push(['remove', k]); styleProps.delete(k) },
    },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  }
  const portals = []
  let preloadCalls = 0
  let currentSessionId = 's-a'
  const avatars = [
    { id: 'gallery/alpha', background: '/alpha.webp', backgroundVideo: '/alpha.mp4' },
    { id: 'gallery/beta', background: '/beta.webp', backgroundVideo: '/beta.mp4' },
  ]
  const bySession = {
    's-a': { currentProfile: { id: 'a', avatar: { id: 'gallery/alpha' } } },
    's-b': { currentProfile: { id: 'b', avatar: { id: 'gallery/beta' } } },
    's-none': { currentProfile: { id: 'c', avatar: { id: null } } },
  }
  const layoutEffectsRun = []
  const scope = {
    Date,
    Image: class MockImage {},
    preloadDecodedImage: () => { preloadCalls += 1; return new Promise(() => {}) }, // intentionally never resolves to prove switch does not block!
    document: { querySelectorAll: selector => selector === '[data-conversation-content]' ? [rootEl] : [] },
    React: { Fragment: 'fragment', useLayoutEffect: (fn, deps) => { layoutEffectsRun.push(deps); return hooks.useEffect(fn, deps) } },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useRef: hooks.useRef,
    useCallback: hooks.useCallback,
    transport: null,
    BackgroundVideo: 'BackgroundVideo',
    useDirectory: () => ({ data: bySession[currentSessionId] }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  Object.assign(scope, new Function('globalThis', ...Object.keys(scope), `${bgSlice}\nreturn { ConversationBackground }`)(scope, ...Object.values(scope)))

  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
  const render = () => {
    portals.length = 0
    hooks.resetCursor()
    return scope.ConversationBackground({ sessionId: currentSessionId, sessions })
  }

  // First render immediately resolves root synchronously (no second render needed!) and mounts video portal + --kode-scene-image.
  render()
  assert.equal(portals.length, 1, 'video portal mounts on very first render without waiting for anchorRef setState')
  assert.equal(styleProps.get('--kode-scene-image'), 'url("/alpha.webp")')
  assert.equal(attrs.has('data-kode-scene'), true)
  assert.equal(attrs.has('data-kode-scene-motion'), true)
  assert.ok(layoutEffectsRun.length > 0, 'scene styles apply via useLayoutEffect')

  // Switch session A -> B: must IMMEDIATELY show B's background and poster without waiting on preloadDecodedImage, and NEVER remove --kode-scene-image in between!
  styleOps.length = 0
  currentSessionId = 's-b'
  render()
  const videoB = flatten(portals[0].node).find(n => n.type === 'BackgroundVideo')
  assert.equal(videoB.props.src, '/beta.mp4')
  assert.equal(videoB.props.poster, '/beta.webp', 'session B receives its own poster immediately on frame 0 instead of session A')
  assert.equal(styleProps.get('--kode-scene-image'), 'url("/beta.webp")')
  assert.equal(preloadCalls, 0, 'switching sessions bypasses 3-concurrency preloadDecodedImage queue')
  assert.equal(styleOps.some(op => op[0] === 'remove' && op[1] === '--kode-scene-image'), false, 'switching A -> B must never flash-clear --kode-scene-image')

  // Switch session B -> session with no wallpaper: immediately clears --kode-scene-image & data-kode-scene.
  currentSessionId = 's-none'
  render()
  assert.equal(styleProps.has('--kode-scene-image'), false, 'clears scene image when target session has no wallpaper')
  assert.equal(attrs.has('data-kode-scene'), false, 'clears data-kode-scene when target session has no wallpaper')
  assert.equal(attrs.has('data-kode-scene-motion'), false)

  hooks.cleanup()
})

test('BackgroundVideo keeps playing across unfocused Electron views, defers pause on transient visibility hide during pending play(), and bounds AbortError retries', async () => {
  const videoSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
    appearanceSource.indexOf('  function localArtworkUrl('),
  )

  // Part A: unfocused document (!document.hasFocus()) never pauses visible video; transient hidden -> visible while play() is pending defers pause without aborting play().
  let focused = false
  let resolvePlay
  const events = []
  const winListeners = new Map()
  const docListeners = new Map()
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }
  const videoA = {
    readyState: 3,
    paused: true,
    ended: false,
    play() {
      events.push('play')
      return new Promise(resolve => { resolvePlay = () => { this.paused = false; resolve() } })
    },
    pause() { this.paused = true; events.push('pause') },
  }
  const hooksA = createHookRunner()
  const scopeA = {
    React: { useRef: initial => { const r = hooksA.useRef(initial); if (r.current === null) r.current = videoA; return r } },
    useState: hooksA.useState,
    useEffect: hooksA.useEffect,
    window: {
      matchMedia: () => reduced,
      addEventListener: (type, fn) => winListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (winListeners.get(type) === fn) winListeners.delete(type) },
    },
    document: {
      hidden: false,
      hasFocus: () => focused,
      documentElement: { hasAttribute: () => false },
      addEventListener: (type, fn) => docListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (docListeners.get(type) === fn) docListeners.delete(type) },
    },
    navigator: {},
    h: (_type, props) => props,
  }
  Object.assign(scopeA, new Function('globalThis', ...Object.keys(scopeA), `${videoSlice}\nreturn { BackgroundVideo }`)(scopeA, ...Object.values(scopeA)))
  hooksA.resetCursor()
  scopeA.BackgroundVideo({ src: '/jitter.mp4', animate: true })
  assert.deepEqual(events, ['play'], 'plays even when document.hasFocus() is false (focus in sibling WebContentsView)')

  // Transient document.hidden while play() is pending -> MUST NOT call pause() immediately!
  scopeA.document.hidden = true
  docListeners.get('visibilitychange')()
  assert.deepEqual(events, ['play'], 'visibility hide during pending play() defers pause instead of aborting play()')

  // Visibility returns before play() resolves -> play() resolves cleanly without pausing!
  scopeA.document.hidden = false
  docListeners.get('visibilitychange')()
  resolvePlay()
  await settle()
  assert.equal(events.includes('pause'), false, 'visibility recovery cancels deferred pause without calling pause()')

  // If still hidden when a pending play() resolves, it pauses cleanly AFTER resolution.
  events.length = 0
  videoA.paused = true
  let resolveSecondPlay
  videoA.play = () => { events.push('play2'); return new Promise(resolve => { resolveSecondPlay = () => { videoA.paused = false; resolve() } }) }
  winListeners.get('focus')()
  scopeA.document.hidden = true
  docListeners.get('visibilitychange')()
  assert.deepEqual(events, ['play2'])
  resolveSecondPlay()
  await settle()
  assert.deepEqual(events, ['play2', 'pause'], 'executes deferred pause once play() resolves while still hidden')
  hooksA.cleanup()

  // Part B: repeated AbortError with readyState >= 2 retries via next frame up to bounded limit (3 retries = 4 total play calls), never infinite loop.
  let abortPlays = 0
  const rafQueue = []
  const videoB = {
    readyState: 3,
    paused: true,
    ended: false,
    play() {
      abortPlays += 1
      const err = new Error('interrupted')
      err.name = 'AbortError'
      return Promise.reject(err)
    },
    pause() { this.paused = true },
  }
  const hooksB = createHookRunner()
  const scopeB = {
    React: { useRef: initial => { const r = hooksB.useRef(initial); if (r.current === null) r.current = videoB; return r } },
    useState: hooksB.useState,
    useEffect: hooksB.useEffect,
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    document: {
      hidden: false,
      hasFocus: () => true,
      documentElement: { hasAttribute: () => false },
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: {},
    h: (_type, props) => props,
  }
  Object.assign(scopeB, new Function('globalThis', ...Object.keys(scopeB), `${videoSlice}\nreturn { BackgroundVideo }`)(scopeB, ...Object.values(scopeB)))
  hooksB.resetCursor()
  scopeB.BackgroundVideo({ src: '/abort.mp4', animate: true })
  for (let i = 0; i < 10; i++) {
    await settle()
    const next = rafQueue.shift()
    if (next) next()
  }
  assert.equal(abortPlays, 4, 'initial play + at most 3 bounded AbortError retries (no infinite loop)')
  assert.equal(rafQueue.length, 0)
  hooksB.cleanup()
})

test('BackgroundVideo deduplicates play() while playPending or !video.paused and ignores initial 0x0 portal IntersectionObserver false callback', async () => {
  const videoSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
    appearanceSource.indexOf('  function localArtworkUrl('),
  )

  let ioCallback = null
  class MockIntersectionObserver {
    constructor(cb) { ioCallback = cb }
    observe() {}
    disconnect() {}
  }
  let resolvePlay = null
  const events = []
  const winListeners = new Map()
  const docListeners = new Map()
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }
  const video = {
    readyState: 3,
    paused: true,
    ended: false,
    play() {
      events.push('play')
      return new Promise(resolve => {
        resolvePlay = () => {
          this.paused = false
          resolve()
        }
      })
    },
    pause() {
      this.paused = true
      events.push('pause')
    },
  }
  const hooks = createHookRunner()
  const scope = {
    IntersectionObserver: MockIntersectionObserver,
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
      hasFocus: () => true,
      documentElement: { hasAttribute: () => false },
      addEventListener: (type, fn) => docListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (docListeners.get(type) === fn) docListeners.delete(type) },
    },
    navigator: {},
    h: (_type, props) => props,
  }
  Object.assign(scope, new Function('globalThis', ...Object.keys(scope), `${videoSlice}\nreturn { BackgroundVideo }`)(scope, ...Object.values(scope)))

  const render = () => {
    hooks.resetCursor()
    return scope.BackgroundVideo({ src: '/race.mp4', animate: true })
  }
  let props = render()
  assert.deepEqual(events, ['play'], 'mount triggers initial play() once')

  // 1. Initial IntersectionObserver callback right after portal append before layout (0x0 rect, isIntersecting: false)
  //    MUST be ignored so it does NOT set deferredPause!
  assert.equal(typeof ioCallback, 'function')
  ioCallback([{ isIntersecting: false, boundingClientRect: { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 } }])

  // 2. Burst of media/focus/visibility/IO events while playPending === true MUST NOT call video.play() again.
  props.onLoadedMetadata()
  props.onLoadedData()
  props.onCanPlay()
  winListeners.get('focus')?.()
  docListeners.get('visibilitychange')?.()
  ioCallback([{ isIntersecting: true, boundingClientRect: { width: 1280, height: 720 } }])
  assert.deepEqual(events, ['play'], 'no duplicate play() while playPending is true')

  // 3. Resolve play() -> because the initial 0x0 IO false was ignored, deferredPause was NOT triggered and video stays playing!
  resolvePlay()
  await settle()
  props = render()
  assert.deepEqual(events, ['play'], 'initial 0x0 IO false did not trigger deferredPause')
  assert.equal(video.paused, false)
  assert.equal(props['data-playing'], 'true')

  // 4. Subsequent events while !video.paused MUST NOT call video.play() again.
  props.onLoadedData()
  props.onCanPlay()
  winListeners.get('focus')?.()
  docListeners.get('visibilitychange')?.()
  ioCallback([{ isIntersecting: true, boundingClientRect: { width: 1280, height: 720 } }])
  assert.deepEqual(events, ['play'], 'no duplicate play() while !video.paused')

  // 5. Subsequent real non-intersecting IO callback (after initial callback) pauses normally.
  ioCallback([{ isIntersecting: false, boundingClientRect: { width: 1280, height: 720, top: -900 } }])
  assert.deepEqual(events, ['play', 'pause'], 'real offscreen IO callback pauses playback')
  hooks.cleanup()
})

test('wallpaper diagnostics resolves relative URLs for cacheLikely, propagates pooledHit to playing, and records video-src-set before loadeddata/canplay on pool hit', async () => {
  const fullSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
  )

  const origin = 'http://127.0.0.1:48974'
  const relVideoUrl = '/api/kode/avatars/background?avatar=gallery%2Fkanade&variant=video&v=7'
  const absVideoUrl = `${origin}${relVideoUrl}`
  const otherVideoUrl = '/api/kode/avatars/background?avatar=gallery%2Ffox&variant=video&v=2'

  let nowMs = 1000
  const resourceEntries = new Map([
    // Resource Timing stores entries by full resolved URL, NOT relative path!
    [absVideoUrl, [{ transferSize: 0, decodedBodySize: 262144, duration: 4 }]],
  ])
  const queriedNames = []
  let createdVideos = 0

  class FakePooledVideoElement {
    constructor() {
      createdVideos += 1
      this.readyState = 4
      this.paused = true
      this.ended = false
      this.muted = true
      this.loop = true
      this.playsInline = true
      this.preload = 'auto'
      this.src = ''
      this.poster = ''
      this.parentElement = null
      this.attrs = new Map()
      this.listeners = new Map()
      this.removedSrc = 0
      this.loadCalls = 0
      this.playDelayResolve = null
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { if (k === 'src') this.removedSrc += 1; this.attrs.delete(k) }
    addEventListener(type, fn) { this.listeners.set(type, fn) }
    removeEventListener(type) { this.listeners.delete(type) }
    play() {
      return new Promise(resolve => {
        this.playDelayResolve = () => {
          this.paused = false
          resolve()
        }
      })
    }
    pause() { this.paused = true }
    load() { this.loadCalls += 1 }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      }
    }
  }

  // Mini React commit harness reproducing real React 18/19 hook order:
  // 1) Render parent ConversationBackground -> portal child BackgroundVideo
  // 2) Commit layout effects (child -> parent) BEFORE passive effects (child -> parent)!
  function createComponentState() {
    return { states: [], refs: [], layoutEffects: [], passiveEffects: [], callbacks: [] }
  }
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  let activeComp = null
  let activeCursors = null
  let pendingLayoutQueue = []
  let pendingPassiveQueue = []

  const rootContainer = {
    children: [],
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
    appendChild(el) { el.parentElement = this; this.children.push(el) },
  }
  const videoPortalContainer = {
    children: [],
    appendChild(el) { el.parentElement = this; this.children.push(el) },
  }

  let currentSessionId = 's-kanade'
  const avatars = [
    { id: 'gallery/kanade', background: '/kanade.webp', backgroundVideo: relVideoUrl },
    { id: 'gallery/fox', background: '/fox.webp', backgroundVideo: otherVideoUrl },
  ]
  const bySession = {
    's-kanade': { currentProfile: { id: 'k', avatar: { id: 'gallery/kanade' } } },
    's-fox': { currentProfile: { id: 'f', avatar: { id: 'gallery/fox' } } },
  }
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }

  const scope = {
    URL,
    Date,
    Math,
    setTimeout: fn => ({ fn, unref() {} }),
    clearTimeout() {},
    location: { href: `${origin}/workspace/s-kanade` },
    performance: {
      now: () => nowMs,
      getEntriesByName: name => {
        queriedNames.push(name)
        return resourceEntries.get(name) ?? []
      },
    },
    HTMLVideoElement: FakePooledVideoElement,
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    document: {
      hidden: false,
      hasFocus: () => true,
      documentElement: { hasAttribute: () => false },
      querySelectorAll: sel => sel === '[data-conversation-content]' ? [rootContainer] : [],
      createElement: tag => { assert.equal(tag, 'video'); return new FakePooledVideoElement() },
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: {},
    React: {
      Fragment: 'fragment',
      useRef: init => {
        const comp = activeComp
        const idx = activeCursors.r++
        if (!(idx in comp.refs)) {
          comp.refs[idx] = { current: init === undefined ? { parentElement: videoPortalContainer } : init }
        }
        return comp.refs[idx]
      },
      useLayoutEffect: (fn, deps) => {
        const comp = activeComp
        const idx = activeCursors.le++
        const prev = comp.layoutEffects[idx]
        if (!prev || !sameDeps(prev.deps, deps)) {
          pendingLayoutQueue.push(() => {
            prev?.cleanup?.()
            const cleanup = fn()
            comp.layoutEffects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
          })
        }
      },
    },
    useState: init => {
      const comp = activeComp
      const idx = activeCursors.s++
      if (!(idx in comp.states)) comp.states[idx] = typeof init === 'function' ? init() : init
      return [comp.states[idx], next => { comp.states[idx] = typeof next === 'function' ? next(comp.states[idx]) : next }]
    },
    useRef: init => scope.React.useRef(init),
    useLayoutEffect: (fn, deps) => scope.React.useLayoutEffect(fn, deps),
    useEffect: (fn, deps) => {
      const comp = activeComp
      const idx = activeCursors.pe++
      const prev = comp.passiveEffects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        pendingPassiveQueue.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          comp.passiveEffects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    useCallback: (fn, deps) => {
      const comp = activeComp
      const idx = activeCursors.c++
      const prev = comp.callbacks[idx]
      if (!prev || !sameDeps(prev.callbacks?.[idx]?.deps ?? prev?.deps, deps)) comp.callbacks[idx] = { fn, deps }
      return comp.callbacks[idx].fn
    },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => ({ type: 'portal', node, target }),
    transport: null,
    useDirectory: () => ({ data: bySession[currentSessionId] }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  Object.assign(scope, new Function(
    'globalThis',
    ...Object.keys(scope),
    `${fullSlice}\nreturn { ConversationBackground, BackgroundVideo, isWallpaperUrlCacheLikely, clearWallpaperTimings, markWallpaperSessionOpened, getWallpaperTimings }`,
  )(scope, ...Object.values(scope)))

  // 1. Direct check on isWallpaperUrlCacheLikely: relative URL resolves against globalThis.location.href even when deltaMs > 40!
  assert.equal(
    scope.isWallpaperUrlCacheLikely(relVideoUrl, 180, false),
    true,
    'resolves relative URL to absolute URL before performance.getEntriesByName so disk/memory cache hits return true',
  )
  assert.equal(queriedNames.at(-1), absVideoUrl)

  const parentComp = createComponentState()
  let mountedChildKey = null
  let mountedChildComp = null
  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }

  function unmountChild(comp) {
    if (!comp) return
    for (const entry of comp.layoutEffects) entry?.cleanup?.()
    for (const entry of comp.passiveEffects) entry?.cleanup?.()
  }

  function renderTree() {
    pendingLayoutQueue = []
    pendingPassiveQueue = []
    activeComp = parentComp
    activeCursors = { s: 0, r: 0, le: 0, pe: 0, c: 0 }
    const tree = scope.ConversationBackground({ sessionId: currentSessionId, sessions })
    const parentLayouts = pendingLayoutQueue
    const parentPassives = pendingPassiveQueue

    const portal = flatten(tree).find(n => n?.type === 'portal')
    const childVNode = portal ? flatten(portal.node).find(n => n?.type === scope.BackgroundVideo) : null
    let childLayouts = []
    let childPassives = []
    if (childVNode) {
      if (childVNode.props.key !== mountedChildKey) {
        unmountChild(mountedChildComp)
        mountedChildKey = childVNode.props.key
        mountedChildComp = createComponentState()
      }
      pendingLayoutQueue = []
      pendingPassiveQueue = []
      activeComp = mountedChildComp
      activeCursors = { s: 0, r: 0, le: 0, pe: 0, c: 0 }
      scope.BackgroundVideo(childVNode.props)
      childLayouts = pendingLayoutQueue
      childPassives = pendingPassiveQueue
    } else if (mountedChildComp) {
      unmountChild(mountedChildComp)
      mountedChildKey = null
      mountedChildComp = null
    }

    // Real React commit phase order: ALL layout effects (child -> parent), THEN ALL passive effects (child -> parent)!
    for (const run of [...childLayouts, ...parentLayouts]) run()
    for (const run of [...childPassives, ...parentPassives]) run()
  }

  // 2. Cold mount s-kanade -> video-1 created (not pooledHit), finishes playing, then switch to s-fox -> parks video-1 in pool!
  scope.clearWallpaperTimings()
  scope.markWallpaperSessionOpened('local', 's-kanade')
  nowMs += 10
  renderTree()
  assert.equal(createdVideos, 1)
  const kanadeEl = videoPortalContainer.children[0]
  nowMs += 90 // deltaMs = 90ms (> 40ms)
  kanadeEl.playDelayResolve()
  await settle()

  const coldPlaying = scope.getWallpaperTimings().find(e => e.stage === 'playing')
  assert.ok(coldPlaying, 'recorded cold playing event')
  assert.equal(coldPlaying.pooledHit, undefined, 'cold mount does not set pooledHit')
  assert.equal(coldPlaying.cacheLikely, true, 'cacheLikely is true via absolute URL match in Resource Timing even at deltaMs=90ms')

  // Replace Resource Timing entry with transferSize > 0 (simulating initial cold HTTP 206 fetch in browser history)
  resourceEntries.set(absVideoUrl, [{ transferSize: 524288, decodedBodySize: 524288, duration: 150 }])

  // Switch away to s-fox so kanadeEl (readyState=4) is parked in BackgroundVideo._pool with preload='metadata'
  currentSessionId = 's-fox'
  nowMs += 200
  scope.markWallpaperSessionOpened('local', 's-fox', { force: true })
  renderTree()
  assert.equal(scope.BackgroundVideo._pool.has(relVideoUrl), true, 'kanade video parked in pool')
  assert.equal(kanadeEl.preload, 'metadata')

  // 3. Switch back to s-kanade (POOL HIT!):
  //    In React commit order, child BackgroundVideo passive useEffect runs BEFORE parent passive useEffect,
  //    so parent useLayoutEffect MUST have already recorded video-src-set before loadeddata/canplay!
  scope.clearWallpaperTimings()
  currentSessionId = 's-kanade'
  nowMs += 200
  scope.markWallpaperSessionOpened('local', 's-kanade', { force: true })
  nowMs += 5
  renderTree()
  assert.equal(kanadeEl.preload, 'auto', 'pool hit restores preload=auto')

  // Resolve play() 75ms later (> 40ms delta, and Resource Timing has transferSize > 0)
  nowMs += 75
  kanadeEl.playDelayResolve()
  await settle()

  const hitTimings = scope.getWallpaperTimings()
  const hitStages = [...hitTimings.map(e => e.stage)]
  assert.deepEqual(
    hitStages,
    ['session-opened', 'avatar-library-ready', 'video-src-set', 'loadeddata', 'canplay', 'playing'],
    `video-src-set strictly precedes loadeddata/canplay/playing on pool hit (got ${hitStages.join(' -> ')})`,
  )
  const hitPlaying = hitTimings.find(e => e.stage === 'playing')
  assert.equal(hitPlaying?.pooledHit, true, 'pool hit propagates pooledHit=true to playing event')
  assert.equal(hitPlaying?.cacheLikely, true, 'pool hit marks playing event cacheLikely=true even when play() resolves >40ms')
  assert.equal(hitTimings.find(e => e.stage === 'loadeddata')?.pooledHit, true)
  assert.equal(hitTimings.find(e => e.stage === 'canplay')?.pooledHit, true)

  unmountChild(mountedChildComp)
  for (const entry of parentComp.layoutEffects) entry?.cleanup?.()
  for (const entry of parentComp.passiveEffects) entry?.cleanup?.()
  scope.BackgroundVideo._pool?.clear()
})

test('BackgroundVideo unlocks playPending via safety timeout and onDomPlaying, resets abortRetryCount on visibility/session switch, and syncs telemetry & playback across same-src session switches', async () => {
  const fullSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
  )

  let nowMs = 2000
  const timers = []
  const rafQueue = []
  const docListeners = new Map()
  let createdVideos = 0

  class FakeReusableVideo {
    constructor() {
      createdVideos += 1
      this.readyState = 1
      this.paused = true
      this.ended = false
      this.muted = true
      this.loop = true
      this.playsInline = true
      this.preload = 'auto'
      this.src = ''
      this.poster = ''
      this.parentElement = null
      this.attrs = new Map()
      this.listeners = new Map()
      this.playCalls = 0
      this.pauseCalls = 0
      this.playImpl = () => {
        this.paused = false
        return Promise.resolve()
      }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { this.attrs.delete(k) }
    addEventListener(type, fn) { this.listeners.set(type, fn) }
    removeEventListener(type) { this.listeners.delete(type) }
    emit(type) { this.listeners.get(type)?.() }
    play() {
      this.playCalls += 1
      return this.playImpl(this.playCalls)
    }
    pause() {
      this.paused = true
      this.pauseCalls += 1
    }
    load() {}
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      }
    }
  }

  function createComponentState() {
    return { states: [], refs: [], layoutEffects: [], passiveEffects: [], callbacks: [] }
  }
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  let activeComp = null
  let activeCursors = null
  let pendingLayoutQueue = []
  let pendingPassiveQueue = []

  const rootContainer = {
    children: [],
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
    appendChild(el) { el.parentElement = this; this.children.push(el) },
  }
  const videoPortalContainer = {
    children: [],
    appendChild(el) { el.parentElement = this; this.children.push(el) },
  }

  let currentSessionId = 's-ds-1'
  const sharedVideoUrl = '/api/kode/avatars/background?avatar=gallery%2Fdeepseek&variant=video&v=1'
  const avatars = [
    { id: 'gallery/deepseek', background: '/ds.webp', backgroundVideo: sharedVideoUrl },
  ]
  const bySession = {
    's-ds-1': { currentProfile: { id: 'a', avatar: { id: 'gallery/deepseek' } } },
    's-ds-2': { currentProfile: { id: 'b', avatar: { id: 'gallery/deepseek' } } },
    's-ds-3': { currentProfile: { id: 'c', avatar: { id: 'gallery/deepseek' } } },
  }
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }

  const scope = {
    URL,
    Date,
    Math,
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: handle => { if (handle) handle.cleared = true },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    location: { href: 'http://127.0.0.1:48974/workspace/s-ds-1' },
    performance: { now: () => nowMs, getEntriesByName: () => [] },
    HTMLVideoElement: FakeReusableVideo,
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    document: {
      hidden: false,
      hasFocus: () => false, // unfocused WebContentsView must still animate!
      documentElement: { hasAttribute: () => false },
      querySelectorAll: sel => sel === '[data-conversation-content]' ? [rootContainer] : [],
      createElement: tag => { assert.equal(tag, 'video'); return new FakeReusableVideo() },
      addEventListener: (t, fn) => docListeners.set(t, fn),
      removeEventListener: (t, fn) => { if (docListeners.get(t) === fn) docListeners.delete(t) },
    },
    navigator: {},
    React: {
      Fragment: 'fragment',
      useRef: init => {
        const comp = activeComp
        const idx = activeCursors.r++
        if (!(idx in comp.refs)) {
          comp.refs[idx] = { current: init === undefined ? { parentElement: videoPortalContainer } : init }
        }
        return comp.refs[idx]
      },
      useLayoutEffect: (fn, deps) => {
        const comp = activeComp
        const idx = activeCursors.le++
        const prev = comp.layoutEffects[idx]
        if (!prev || !sameDeps(prev.deps, deps)) {
          pendingLayoutQueue.push(() => {
            prev?.cleanup?.()
            const cleanup = fn()
            comp.layoutEffects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
          })
        }
      },
    },
    useState: init => {
      const comp = activeComp
      const idx = activeCursors.s++
      if (!(idx in comp.states)) comp.states[idx] = typeof init === 'function' ? init() : init
      return [comp.states[idx], next => { comp.states[idx] = typeof next === 'function' ? next(comp.states[idx]) : next }]
    },
    useRef: init => scope.React.useRef(init),
    useLayoutEffect: (fn, deps) => scope.React.useLayoutEffect(fn, deps),
    useEffect: (fn, deps) => {
      const comp = activeComp
      const idx = activeCursors.pe++
      const prev = comp.passiveEffects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        pendingPassiveQueue.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          comp.passiveEffects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    useCallback: (fn, deps) => {
      const comp = activeComp
      const idx = activeCursors.c++
      const prev = comp.callbacks[idx]
      if (!prev || !sameDeps(prev?.deps, deps)) comp.callbacks[idx] = { fn, deps }
      return comp.callbacks[idx].fn
    },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => ({ type: 'portal', node, target }),
    transport: null,
    useDirectory: () => ({ data: bySession[currentSessionId] }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  Object.assign(scope, new Function(
    'globalThis',
    ...Object.keys(scope),
    `${fullSlice}\nreturn { ConversationBackground, BackgroundVideo, clearWallpaperTimings, markWallpaperSessionOpened, getWallpaperTimings }`,
  )(scope, ...Object.values(scope)))

  const parentComp = createComponentState()
  let mountedChildKey = null
  let mountedChildComp = null
  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
  function renderTree() {
    pendingLayoutQueue = []
    pendingPassiveQueue = []
    activeComp = parentComp
    activeCursors = { s: 0, r: 0, le: 0, pe: 0, c: 0 }
    const tree = scope.ConversationBackground({ sessionId: currentSessionId, sessions })
    const parentLayouts = pendingLayoutQueue
    const parentPassives = pendingPassiveQueue
    const portal = flatten(tree).find(n => n?.type === 'portal')
    const childVNode = portal ? flatten(portal.node).find(n => n?.type === scope.BackgroundVideo) : null
    let childLayouts = []
    let childPassives = []
    if (childVNode) {
      if (childVNode.props.key !== mountedChildKey) {
        for (const entry of mountedChildComp?.layoutEffects ?? []) entry?.cleanup?.()
        for (const entry of mountedChildComp?.passiveEffects ?? []) entry?.cleanup?.()
        mountedChildKey = childVNode.props.key
        mountedChildComp = createComponentState()
      }
      pendingLayoutQueue = []
      pendingPassiveQueue = []
      activeComp = mountedChildComp
      activeCursors = { s: 0, r: 0, le: 0, pe: 0, c: 0 }
      scope.BackgroundVideo(childVNode.props)
      childLayouts = pendingLayoutQueue
      childPassives = pendingPassiveQueue
    }
    for (const run of [...childLayouts, ...parentLayouts]) run()
    for (const run of [...childPassives, ...parentPassives]) run()
  }

  // 1. Mount s-ds-1 at readyState=1 (even with document.hasFocus() === false): must NOT call play() until readyState >= 2.
  scope.clearWallpaperTimings()
  scope.markWallpaperSessionOpened('local', 's-ds-1')
  renderTree()
  assert.equal(createdVideos, 1)
  const el = videoPortalContainer.children[0]
  assert.equal(el.playCalls, 0, 'readyState=1 does not prematurely call play()')

  // 2. Simulate hung play() promise on loadeddata -> onDomPlaying unlocks playPending immediately; safety timeout also unlocks hung play().
  el.playImpl = () => new Promise(() => {}) // never resolves
  el.readyState = 4
  el.emit('loadeddata')
  assert.equal(el.playCalls, 1, 'loadeddata at readyState>=2 triggers play()')
  const safetyTimer1 = timers.find(t => t.delay === 2500 && !t.cleared)
  assert.ok(safetyTimer1, 'schedules playPending safety timeout')
  // Native autoplay fires 'playing' while play() promise is still pending -> onDomPlaying resets playPending and clears timer!
  el.paused = false
  el.emit('playing')
  assert.equal(safetyTimer1.cleared, true, 'onDomPlaying clears playPending safety timer and resets playPending')
  assert.equal(el.attrs.get('data-playing'), 'true')

  // Now pause and trigger another hung play() where 'playing' does NOT fire -> safety timeout unlocks playPending and retries!
  el.paused = true
  let hungCount = 0
  el.playImpl = () => {
    hungCount += 1
    if (hungCount === 1) return new Promise(() => {}) // first hangs
    el.paused = false
    return Promise.resolve() // retry after safety timeout succeeds!
  }
  el.emit('canplay')
  assert.equal(hungCount, 1)
  const activeSafetyTimer = timers.find(t => t.delay === 2500 && !t.cleared)
  assert.ok(activeSafetyTimer, 'schedules safety timer for hung play()')
  activeSafetyTimer.fn()
  await settle()
  assert.equal(hungCount, 2, 'playPending safety timeout unlocks hung play() and retries playback')
  assert.equal(el.paused, false)

  // 3. Exhaust 3 AbortError retries on s-ds-1 (1 + 3 = 4 play attempts), leaving video paused.
  el.paused = true
  let abortCalls = 0
  el.playImpl = () => {
    abortCalls += 1
    const err = new Error('aborted')
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  el.emit('canplay')
  for (let i = 0; i < 6; i++) {
    await settle()
    const next = rafQueue.shift()
    if (next) next()
  }
  assert.equal(abortCalls, 4, 'exhausted initial play + 3 AbortError retries')
  assert.equal(el.paused, true)

  // 4. Switch to s-ds-2 with the SAME video URL -> resets abortRetryCount, reuses exact same <video> DOM, resumes playback, and emits full navId telemetry!
  el.playImpl = () => { el.paused = false; return Promise.resolve() }
  scope.clearWallpaperTimings()
  currentSessionId = 's-ds-2'
  nowMs += 100
  scope.markWallpaperSessionOpened('local', 's-ds-2', { force: true })
  nowMs += 4
  renderTree()
  await settle()
  assert.equal(createdVideos, 1, 'same-src session switch keeps exact same <video> DOM instance')
  assert.equal(el.paused, false, 'session switch resets abortRetryCount and resumes playback')
  const s2Timings = scope.getWallpaperTimings()
  assert.deepEqual(
    s2Timings.map(e => e.stage),
    ['session-opened', 'avatar-library-ready', 'video-src-set', 'loadeddata', 'canplay', 'playing'],
    'same-src switch from paused state records complete telemetry sequence',
  )
  assert.equal(s2Timings.find(e => e.stage === 'playing')?.pooledHit, true)

  // 5. Switch to s-ds-3 with the SAME video URL while ALREADY playing -> emits immediate loadeddata/canplay/playing telemetry without redundant play()!
  const playsBeforeS3 = el.playCalls
  scope.clearWallpaperTimings()
  currentSessionId = 's-ds-3'
  nowMs += 100
  scope.markWallpaperSessionOpened('local', 's-ds-3', { force: true })
  nowMs += 3
  renderTree()
  assert.equal(el.playCalls, playsBeforeS3, 'already-playing same-src switch does not call play() again')
  const s3Timings = scope.getWallpaperTimings()
  assert.deepEqual(
    s3Timings.map(e => e.stage),
    ['session-opened', 'avatar-library-ready', 'video-src-set', 'loadeddata', 'canplay', 'playing'],
    'already-playing same-src switch syncs readyState and playing telemetry immediately',
  )
  assert.equal(s3Timings.find(e => e.stage === 'playing')?.pooledHit, true)
  assert.equal(s3Timings.find(e => e.stage === 'playing')?.readyState, 4)

  // 6. Exhaust 3 AbortErrors again, then visibilitychange (hidden -> visible) also resets abortRetryCount and recovers playback!
  el.paused = true
  let visAborts = 0
  el.playImpl = () => {
    visAborts += 1
    const err = new Error('aborted')
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  el.emit('canplay')
  for (let i = 0; i < 6; i++) {
    await settle()
    const next = rafQueue.shift()
    if (next) next()
  }
  assert.equal(visAborts, 4)
  el.playImpl = () => { el.paused = false; return Promise.resolve() }
  scope.document.hidden = true
  docListeners.get('visibilitychange')()
  scope.document.hidden = false
  docListeners.get('visibilitychange')()
  await settle()
  assert.equal(el.paused, false, 'visibilitychange back to visible resets abortRetryCount and resumes playback')

  for (const entry of mountedChildComp?.layoutEffects ?? []) entry?.cleanup?.()
  for (const entry of mountedChildComp?.passiveEffects ?? []) entry?.cleanup?.()
  for (const entry of parentComp.layoutEffects) entry?.cleanup?.()
  for (const entry of parentComp.passiveEffects) entry?.cleanup?.()
  scope.BackgroundVideo._pool?.clear()
})

test('battery video policy plays on AC and 90% battery, pauses with distinct status copy on <20% battery / critical thermal / saveData across preview and pooled reuse=true video, caches getBattery rejections, and mounts role="status" outside role="img"', async () => {
  const fullSlice = appearanceSource.slice(
    appearanceSource.indexOf('  const canAnimate ='),
    appearanceSource.indexOf('  function syncAvatarAnimationTimer('),
  ) + appearanceSource.slice(
    appearanceSource.indexOf('  function BackgroundVideo('),
  )

  const htmlAttrs = new Map([['data-kode-power-source', 'ac']])
  const htmlRoot = {
    setAttribute: (k, v) => htmlAttrs.set(k, String(v)),
    getAttribute: k => (htmlAttrs.has(k) ? htmlAttrs.get(k) : null),
    removeAttribute: k => htmlAttrs.delete(k),
    hasAttribute: k => htmlAttrs.has(k),
  }
  const winListeners = new Map()
  const addWinListener = (type, fn) => {
    const set = winListeners.get(type) ?? new Set()
    set.add(fn)
    winListeners.set(type, set)
  }
  const removeWinListener = (type, fn) => { winListeners.get(type)?.delete(fn) }
  const emitWin = type => { for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type }) }

  const reducedListeners = new Set()
  const reduced = {
    matches: false,
    addEventListener: (_type, fn) => reducedListeners.add(fn),
    removeEventListener: (_type, fn) => reducedListeners.delete(fn),
    setMatches(next) {
      this.matches = next
      for (const fn of [...reducedListeners]) fn({ matches: next })
    },
  }

  const connectionListeners = new Set()
  const connection = {
    saveData: false,
    addEventListener: (type, fn) => { if (type === 'change') connectionListeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'change') connectionListeners.delete(fn) },
    setSaveData(next) {
      this.saveData = next
      for (const fn of [...connectionListeners]) fn({ type: 'change' })
    },
  }

  const batteryListeners = new Map()
  const battery = {
    charging: true,
    level: 1.0,
    addEventListener(type, fn) {
      const set = batteryListeners.get(type) ?? new Set()
      set.add(fn)
      batteryListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      batteryListeners.get(type)?.delete(fn)
    },
    emit(type) {
      for (const fn of [...(batteryListeners.get(type) ?? [])]) fn({ type })
    },
  }

  function makeDomElement(tag, className = '') {
    const attrs = new Map()
    const classes = new Set(className.split(/\s+/).filter(Boolean))
    return {
      tagName: tag.toUpperCase(),
      className,
      style: {},
      textContent: '',
      parentElement: null,
      children: [],
      attrs,
      get nextSibling() {
        if (!this.parentElement) return null
        const idx = this.parentElement.children.indexOf(this)
        return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null
      },
      get nextElementSibling() {
        return this.nextSibling
      },
      classList: { contains: name => classes.has(name) },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      hasAttribute(k) { return attrs.has(k) },
      removeAttribute(k) { attrs.delete(k) },
      appendChild(child) {
        if (child.parentElement) child.parentElement.removeChild?.(child)
        child.parentElement = this
        this.children.push(child)
        return child
      },
      insertBefore(child, referenceNode) {
        if (!referenceNode) return this.appendChild(child)
        if (child.parentElement) child.parentElement.removeChild?.(child)
        child.parentElement = this
        const refIdx = this.children.indexOf(referenceNode)
        if (refIdx >= 0) this.children.splice(refIdx, 0, child)
        else this.children.push(child)
        return child
      },
      removeChild(child) {
        const idx = this.children.indexOf(child)
        if (idx >= 0) this.children.splice(idx, 1)
        if (child.parentElement === this) child.parentElement = null
      },
      remove() {
        this.parentElement?.removeChild?.(this)
      },
    }
  }

  class FakePooledVideo extends Object {
    constructor() {
      super()
      Object.assign(this, makeDomElement('video'))
      this.readyState = 4
      this.paused = true
      this.ended = false
      this.muted = true
      this.loop = true
      this.playsInline = true
      this.preload = 'auto'
      this.autoplay = false
      this.src = ''
      this.poster = ''
      this.calls = []
      this.domListeners = new Map()
    }
    addEventListener(type, fn) { this.domListeners.set(type, fn) }
    removeEventListener(type) { this.domListeners.delete(type) }
    play() {
      this.calls.push('play')
      this.paused = false
      return Promise.resolve()
    }
    pause() {
      this.calls.push('pause')
      this.paused = true
    }
    load() {
      this.calls.push('load')
    }
  }

  // Mirror real AvatarChoices / BotAppearanceInline DOM:
  // <div class="kode-avatar-content">
  //   <div class="kode-avatar-preview" role="img"><video /></div>
  //   <div class="kode-background-controls" />
  // </div>
  const avatarContent = makeDomElement('div', 'kode-avatar-content')
  const previewContainer = makeDomElement('div', 'kode-avatar-preview')
  previewContainer.setAttribute('role', 'img')
  const backgroundControls = makeDomElement('div', 'kode-background-controls')
  avatarContent.appendChild(previewContainer)
  avatarContent.appendChild(backgroundControls)

  const previewVideoCalls = []
  const previewVideoEl = Object.assign(makeDomElement('video'), {
    readyState: 3,
    paused: true,
    ended: false,
    muted: true,
    play() {
      previewVideoCalls.push('play')
      this.paused = false
      return Promise.resolve()
    },
    pause() {
      previewVideoCalls.push('pause')
      this.paused = true
    },
  })
  previewContainer.appendChild(previewVideoEl)

  const pooledContainer = makeDomElement('div', 'kode-scene-video')
  const sceneRootAttrs = new Map()
  const sceneRootEl = {
    style: { setProperty() {}, removeProperty() {} },
    setAttribute: (k, v) => sceneRootAttrs.set(k, String(v)),
    getAttribute: k => (sceneRootAttrs.has(k) ? sceneRootAttrs.get(k) : null),
    hasAttribute: k => sceneRootAttrs.has(k),
    removeAttribute: k => sceneRootAttrs.delete(k),
  }

  const previewHooks = createHookRunner()
  const pooledHooks = createHookRunner()
  const sceneHooks = createHookRunner()
  let activeHookRunner = previewHooks
  const portals = []

  const scope = {
    Date,
    Math,
    Event,
    HTMLVideoElement: FakePooledVideo,
    performance: { now: () => 1000 },
    window: {
      matchMedia: () => reduced,
      addEventListener: addWinListener,
      removeEventListener: removeWinListener,
      dispatchEvent: event => emitWin(event.type),
    },
    document: {
      hidden: false,
      hasFocus: () => true,
      documentElement: htmlRoot,
      querySelectorAll: sel => (sel === '[data-conversation-content]' ? [sceneRootEl] : []),
      createElement: tag => (tag === 'video' ? new FakePooledVideo() : makeDomElement(tag)),
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: {
      connection,
      getBattery: () => Promise.resolve(battery),
    },
    kodeT: text => text,
    React: {
      Fragment: 'fragment',
      useRef: initial => {
        const r = activeHookRunner.useRef(initial)
        if (activeHookRunner === previewHooks && initial === null && r.current === null) r.current = previewVideoEl
        if (activeHookRunner === pooledHooks && initial === undefined && r.current === undefined) {
          r.current = { parentElement: pooledContainer }
        }
        return r
      },
    },
    useState: init => activeHookRunner.useState(init),
    useEffect: (fn, deps) => activeHookRunner.useEffect(fn, deps),
    useRef: init => activeHookRunner.useRef(init),
    useCallback: (fn, deps) => activeHookRunner.useCallback(fn, deps),
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createPortal: (node, target) => { portals.push({ node, target }); return { type: 'portal', node, target } },
    transport: null,
    useDirectory: () => ({ data: { currentProfile: { id: 'claude', avatar: { id: 'gallery/kanade' } } } }),
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/kanade', background: '/kanade.webp', backgroundVideo: '/kanade.mp4' }] }),
    useBackgroundPreference: () => ['motion', () => {}],
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    botOfSession: () => undefined,
  }
  Object.assign(scope, new Function(
    'globalThis',
    ...Object.keys(scope),
    `${fullSlice}\nreturn { canAnimate, getPowerMotionState, BackgroundVideo, ConversationBackground }`,
  )(scope, ...Object.values(scope)))
  scope.BackgroundVideo._pool?.clear()

  const hasRoleImgAncestor = node => {
    for (let cur = node?.parentElement; cur; cur = cur.parentElement) {
      if (cur.getAttribute?.('role') === 'img') return true
    }
    return false
  }
  const findStatusNotices = root => {
    const out = []
    const walk = el => {
      if (el?.getAttribute?.('role') === 'status') out.push(el)
      for (const child of el?.children ?? []) walk(child)
    }
    walk(root)
    return out
  }

  const sessions = { list: { getSnapshot: () => ({ byId: {} }) } }
  let pooledSrc = '/kanade.mp4'
  const renderAll = () => {
    activeHookRunner = previewHooks
    previewHooks.resetCursor()
    const videoVNode = scope.BackgroundVideo({ src: '/kanade.mp4', poster: '/kanade.webp', animate: true, reuse: false })

    activeHookRunner = pooledHooks
    pooledHooks.resetCursor()
    scope.BackgroundVideo({ src: pooledSrc, poster: '/kanade.webp', animate: true, reuse: true })
    const pooledVideoEl = pooledContainer.children[0] ?? null

    portals.length = 0
    activeHookRunner = sceneHooks
    sceneHooks.resetCursor()
    scope.ConversationBackground({ sessionId: 's-power', sessions })
    const sceneLayer = portals[0]?.node ?? null
    return { videoProps: videoVNode.props, pooledVideoEl, sceneLayer }
  }

  await settle()

  // 1. AC power: normal playback (canAnimate() === true), even while charging a low battery on AC.
  battery.charging = true
  battery.level = 0.15
  htmlAttrs.set('data-kode-power-source', 'ac')
  emitWin('kode-power')
  let rendered = renderAll()
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), true, 'AC power allows animation')
  assert.equal(previewVideoEl.paused, false, 'preview video plays on AC power')
  assert.equal(rendered.pooledVideoEl.paused, false, 'pooled reuse=true video plays on AC power')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-playing'), 'true')
  assert.equal(rendered.pooledVideoEl.hasAttribute('data-kode-power-paused'), false)
  assert.equal(rendered.videoProps['data-playing'], 'true')
  assert.equal(rendered.videoProps['data-kode-power-paused'], undefined)
  assert.equal(htmlAttrs.has('data-kode-power-paused'), false)
  assert.equal(sceneRootAttrs.has('data-kode-power-paused'), false)
  assert.equal(sceneRootAttrs.has('data-kode-scene-motion'), true)
  assert.equal(rendered.sceneLayer.props['data-kode-power-paused'], undefined)
  assert.equal(findStatusNotices(avatarContent).length, 0)

  // 2. Battery power at 90% (high battery unplug) + non-critical thermal ('fair' / 'serious'): STILL PLAYS!
  const pauseCountBeforeUnplug = previewVideoCalls.filter(c => c === 'pause').length
  htmlAttrs.set('data-kode-power-source', 'battery')
  htmlAttrs.set('data-kode-thermal-state', 'fair')
  battery.charging = false
  battery.level = 0.90
  battery.emit('chargingchange')
  battery.emit('levelchange')
  emitWin('kode-power')
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), true, '90% battery unplug keeps canAnimate() === true')
  assert.equal(scope.getPowerMotionState().paused, false)
  assert.equal(previewVideoEl.paused, false, '90% battery unplug must NOT call video.pause()')
  assert.equal(rendered.pooledVideoEl.paused, false, 'pooled reuse=true video stays playing at 90% battery')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-playing'), 'true')
  assert.equal(previewVideoCalls.filter(c => c === 'pause').length, pauseCountBeforeUnplug, 'zero silent pause on 90% battery unplug')
  assert.equal(rendered.videoProps['data-playing'], 'true')
  assert.equal(rendered.videoProps['data-kode-power-paused'], undefined)
  assert.equal(htmlAttrs.has('data-kode-power-paused'), false)
  assert.equal(previewContainer.hasAttribute('data-kode-power-paused'), false)
  assert.equal(rendered.sceneLayer.props['data-kode-power-paused'], undefined)
  assert.equal(sceneRootAttrs.has('data-kode-scene-motion'), true)
  assert.equal(findStatusNotices(avatarContent).length, 0)

  // 3. Battery power at 15% (< 20% low battery): pauses both preview & pooled video, mounts role="status" OUTSIDE role="img"!
  battery.level = 0.15
  battery.emit('levelchange')
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), false, '15% discharging battery pauses animation')
  assert.equal(scope.getPowerMotionState().reason, 'low-battery')
  assert.equal(previewVideoEl.paused, true, '15% low battery pauses preview video')
  assert.equal(rendered.pooledVideoEl.paused, true, '15% low battery pauses pooled reuse=true video')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-playing'), 'false')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-paused'), 'true')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-status'), '低电量省电模式已暂停动态壁纸')
  assert.equal(rendered.videoProps['data-playing'], 'false')
  assert.equal(rendered.videoProps['data-kode-power-paused'], 'true')
  assert.equal(rendered.videoProps['data-kode-power-status'], '低电量省电模式已暂停动态壁纸')
  assert.equal(rendered.videoProps.title, '低电量省电模式已暂停动态壁纸')
  assert.equal(htmlAttrs.get('data-kode-power-paused'), 'true')
  assert.equal(htmlAttrs.get('data-kode-power-pause-reason'), 'low-battery')
  assert.equal(sceneRootAttrs.get('data-kode-power-paused'), 'true')
  assert.equal(sceneRootAttrs.has('data-kode-scene-motion'), false, 'paused scene clears data-kode-scene-motion')
  assert.equal(rendered.sceneLayer.props['data-kode-power-paused'], 'true')
  assert.equal(rendered.sceneLayer.props['data-kode-power-status'], '低电量省电模式已暂停动态壁纸')
  assert.equal(previewContainer.getAttribute('data-kode-power-paused'), 'true')

  const noticesAtLowBatt = findStatusNotices(avatarContent)
  assert.equal(noticesAtLowBatt.length, 1, 'mounts exactly one role="status" notice')
  const statusNotice = noticesAtLowBatt[0]
  assert.equal(statusNotice.textContent, '低电量省电模式已暂停动态壁纸')
  assert.equal(findStatusNotices(previewContainer).length, 0, 'role="status" must NOT be inside role="img" previewContainer')
  assert.equal(hasRoleImgAncestor(statusNotice), false, 'role="status" has zero role="img" ancestors')
  assert.equal(statusNotice.parentElement, avatarContent)
  assert.equal(previewContainer.nextSibling, statusNotice, 'role="status" sits immediately after .kode-avatar-preview')
  assert.equal(statusNotice.nextSibling, backgroundControls, 'role="status" precedes .kode-background-controls without displacing layout')

  // Switching pooled video src while power-paused parks old video in BackgroundVideo._pool WITHOUT stale data-kode-power-paused attrs!
  const firstPooledEl = rendered.pooledVideoEl
  pooledSrc = '/other.mp4'
  rendered = renderAll()
  assert.equal(scope.BackgroundVideo._pool.has('/kanade.mp4'), true, 'parked previous video in pool')
  assert.equal(firstPooledEl.hasAttribute('data-kode-power-paused'), false, 'pooled entry strips stale data-kode-power-paused')
  assert.equal(firstPooledEl.hasAttribute('data-kode-power-status'), false, 'pooled entry strips stale data-kode-power-status')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-paused'), 'true', 'newly mounted pooled video reflects active pause')

  // Plugging AC back in & switching back to pooled '/kanade.mp4' clears pause state, upgrades preload=auto, and resumes!
  htmlAttrs.set('data-kode-power-source', 'ac')
  battery.charging = true
  battery.emit('chargingchange')
  emitWin('kode-power')
  pooledSrc = '/kanade.mp4'
  await settle()
  rendered = renderAll()
  await settle()
  rendered = renderAll()
  assert.equal(rendered.pooledVideoEl, firstPooledEl, 'reused pooled video element on switch back')
  assert.equal(rendered.pooledVideoEl.preload, 'auto', 'pool hit upgrades preload back to auto when power recovers')
  assert.equal(rendered.pooledVideoEl.paused, false, 'pooled video resumes playback when AC returns')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-playing'), 'true')
  assert.equal(rendered.pooledVideoEl.hasAttribute('data-kode-power-paused'), false)
  assert.equal(scope.canAnimate(), true, 'plugging AC back in restores canAnimate() === true')
  assert.equal(previewVideoEl.paused, false, 'preview video resumes automatically when AC returns')
  assert.equal(rendered.videoProps['data-playing'], 'true')
  assert.equal(rendered.videoProps['data-kode-power-paused'], undefined)
  assert.equal(htmlAttrs.has('data-kode-power-paused'), false)
  assert.equal(previewContainer.hasAttribute('data-kode-power-paused'), false)
  assert.equal(findStatusNotices(avatarContent).length, 0, 'removes sibling role="status" notice once AC returns')
  assert.equal(rendered.sceneLayer.props['data-kode-power-paused'], undefined)

  // 4. Critical thermal state ('critical') pauses with thermal-specific status copy, then recovers on 'nominal'!
  htmlAttrs.set('data-kode-thermal-state', 'critical')
  emitWin('kode-power')
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), false, 'thermalState=critical pauses animation even on AC')
  assert.equal(scope.getPowerMotionState().reason, 'thermal')
  assert.equal(previewVideoEl.paused, true)
  assert.equal(rendered.pooledVideoEl.paused, true)
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-paused'), 'true')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-status'), '设备温度过高已暂停动态壁纸')
  assert.equal(rendered.videoProps['data-kode-power-status'], '设备温度过高已暂停动态壁纸')
  assert.equal(rendered.sceneLayer.props['data-kode-power-status'], '设备温度过高已暂停动态壁纸')
  assert.equal(findStatusNotices(avatarContent)[0]?.textContent, '设备温度过高已暂停动态壁纸')
  assert.equal(hasRoleImgAncestor(findStatusNotices(avatarContent)[0]), false)

  htmlAttrs.set('data-kode-thermal-state', 'nominal')
  emitWin('kode-power')
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), true)
  assert.equal(previewVideoEl.paused, false)
  assert.equal(rendered.pooledVideoEl.paused, false)
  assert.equal(findStatusNotices(avatarContent).length, 0)

  // 5. Data Saver (navigator.connection.saveData) pauses with save-data-specific status copy, then recovers!
  connection.setSaveData(true)
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), false, 'navigator.connection.saveData pauses animation')
  assert.equal(scope.getPowerMotionState().reason, 'save-data')
  assert.equal(previewVideoEl.paused, true)
  assert.equal(rendered.pooledVideoEl.paused, true)
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-paused'), 'true')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-kode-power-status'), '省流模式已暂停动态壁纸')
  assert.equal(rendered.videoProps['data-kode-power-status'], '省流模式已暂停动态壁纸')
  assert.equal(rendered.sceneLayer.props['data-kode-power-status'], '省流模式已暂停动态壁纸')
  assert.equal(findStatusNotices(avatarContent)[0]?.textContent, '省流模式已暂停动态壁纸')
  assert.equal(hasRoleImgAncestor(findStatusNotices(avatarContent)[0]), false)

  connection.setSaveData(false)
  await settle()
  rendered = renderAll()
  assert.equal(scope.canAnimate(), true)
  assert.equal(previewVideoEl.paused, false)
  assert.equal(rendered.pooledVideoEl.paused, false)
  assert.equal(findStatusNotices(avatarContent).length, 0)

  // 6. getBattery() rejection negative cache & missing getBattery safe fallback on battery power!
  htmlAttrs.set('data-kode-power-source', 'battery')
  let rejectCalls = 0
  scope.navigator.getBattery = () => {
    rejectCalls += 1
    return Promise.reject(new Error('SecurityError'))
  }
  emitWin('kode-power')
  await settle()
  for (let i = 0; i < 8; i++) {
    assert.equal(scope.canAnimate(), true, 'rejected getBattery() safely falls back to allowing playback on battery')
    assert.equal(scope.getPowerMotionState().paused, false)
  }
  assert.equal(rejectCalls, 1, 'negative cache prevents repeated getBattery() calls after rejection')

  let syncThrowCalls = 0
  scope.navigator.getBattery = () => {
    syncThrowCalls += 1
    throw new Error('NotSupportedError')
  }
  for (let i = 0; i < 5; i++) {
    assert.equal(scope.canAnimate(), true)
  }
  assert.equal(syncThrowCalls, 1, 'negative cache also memoizes synchronous getBattery() throws')

  // Missing getBattery() (e.g. unsupported WebView / legacy data-kode-battery fallback without level) never silently freezes!
  delete scope.navigator.getBattery
  htmlAttrs.delete('data-kode-power-source')
  htmlAttrs.set('data-kode-battery', '')
  emitWin('kode-power')
  rendered = renderAll()
  assert.equal(scope.canAnimate(), true, 'missing getBattery() never pauses on legacy data-kode-battery without known <20% level')
  assert.equal(scope.getPowerMotionState().onBattery, true)
  assert.equal(scope.getPowerMotionState().batteryLevel, null)
  assert.equal(previewVideoEl.paused, false)
  assert.equal(rendered.pooledVideoEl.paused, false)
  htmlAttrs.delete('data-kode-battery')
  htmlAttrs.set('data-kode-power-source', 'ac')

  // 7. prefers-reduced-motion: reduce strictly pauses both preview & pooled video without power-paused label!
  reduced.setMatches(true)
  await settle()
  rendered = renderAll()
  assert.equal(previewVideoEl.paused, true, 'prefers-reduced-motion: reduce strictly pauses preview video')
  assert.equal(rendered.pooledVideoEl.paused, true, 'prefers-reduced-motion: reduce strictly pauses pooled video')
  assert.equal(rendered.pooledVideoEl.getAttribute('data-playing'), 'false')
  assert.equal(rendered.pooledVideoEl.hasAttribute('data-kode-power-paused'), false)
  assert.equal(rendered.videoProps['data-playing'], 'false')
  assert.equal(rendered.videoProps.autoPlay, false)
  assert.equal(rendered.videoProps['data-kode-power-paused'], undefined, 'accessibility pause is not mislabeled as power pause')
  assert.equal(findStatusNotices(avatarContent).length, 0)

  reduced.setMatches(false)
  await settle()
  rendered = renderAll()
  assert.equal(previewVideoEl.paused, false, 'clearing prefers-reduced-motion resumes preview video')
  assert.equal(rendered.pooledVideoEl.paused, false, 'clearing prefers-reduced-motion resumes pooled video')
  assert.equal(rendered.videoProps['data-playing'], 'true')

  previewHooks.cleanup()
  pooledHooks.cleanup()
  sceneHooks.cleanup()
  assert.equal(findStatusNotices(avatarContent).length, 0, 'cleanup removes any sibling status notice')
  scope.BackgroundVideo._pool?.clear()
})
