/** P0 avatar load performance tests:
 * 1. avatarAnimationFrames: 4-frame evenly-spaced cap for awaiting/error/failed, static 1-frame done.
 * 2. AgentAvatar: static frame 0 for compact / size <= 20 avatars, ticker decode backpressure, non-sticky failedStage=2 recovery & bounded 1x retry.
 * 3. Single versioned request: botProfile / avatarObjectForId / AgentAvatar avoid unversioned + versioned double fetch while local library loads, with fallback on library error or remote host.
 * 4. First-paint metadata unblocking: AgentIdentity early render via bot/workspaceDirectory/hint; useDirectory silent background refresh; sessionTreeStore TTL reuse across session switches.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const fullSource = await readAgentClientSource()
const appearanceSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
const directorySource = await readFile(new URL('../src/agent-client/agent-directory.js', import.meta.url), 'utf8')
const composerSource = await readFile(new URL('../src/agent-client/composer.js', import.meta.url), 'utf8')
const subagentsSource = await readFile(new URL('../src/agent-client/subagents-pill.js', import.meta.url), 'utf8')
const panelSource = await readFile(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match) : key
const plain = value => JSON.parse(JSON.stringify(value))
const between = (src, from, to) => {
  const start = src.indexOf(from)
  assert.ok(start >= 0, `missing start anchor: ${from}`)
  const end = src.indexOf(to, start)
  assert.ok(end > start, `missing end anchor: ${to}`)
  return src.slice(start, end)
}

function createHookHarness() {
  const states = []
  const refs = []
  const effects = []
  let sIdx = 0
  let rIdx = 0
  let eIdx = 0
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  return {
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
        effects[idx] = { deps, cleanup: fn() }
      }
    },
    reset() { sIdx = 0; rIdx = 0; eIdx = 0 },
    cleanupAll() {
      for (const effect of effects) effect?.cleanup?.()
      effects.length = 0; states.length = 0; refs.length = 0
    },
  }
}

test('avatarAnimationFrames caps awaiting/error/failed to 4 evenly-spaced frames (keeping first & last) and keeps done static at frame 0', () => {
  const scope = {}
  vm.runInNewContext(between(appearanceSource, '  function avatarAnimationStatus(', '  const avatarAnimationListeners'), scope)

  const make = (prefix, count) => Array.from({ length: count }, (_, i) => `/f/${prefix}/${i + 1}.png`)
  const artwork = {
    animations: {
      idle: make('idle', 12),
      running: make('run', 24),
      awaiting: make('await', 24),
      error: make('err', 16),
    },
  }

  const awaiting24 = plain(scope.avatarAnimationFrames(artwork, 'awaiting'))
  assert.equal(awaiting24.length, 4)
  assert.equal(awaiting24[0], '/f/await/1.png', 'preserves first semantic frame')
  assert.equal(awaiting24[3], '/f/await/24.png', 'preserves last semantic frame')
  assert.deepEqual(awaiting24, ['/f/await/1.png', '/f/await/9.png', '/f/await/16.png', '/f/await/24.png'])

  const error16 = plain(scope.avatarAnimationFrames(artwork, 'error'))
  assert.deepEqual(error16, ['/f/err/1.png', '/f/err/6.png', '/f/err/11.png', '/f/err/16.png'])
  assert.deepEqual(plain(scope.avatarAnimationFrames(artwork, 'failed')), error16)

  // done without dedicated done folder stays on static idle[0] (never plays 12 idle frames).
  assert.deepEqual(plain(scope.avatarAnimationFrames(artwork, 'done')), ['/f/idle/1.png'])

  // done with dedicated done folder still stays static at done[0].
  const withDone = { animations: { idle: make('idle', 12), done: make('done', 8) } }
  assert.deepEqual(plain(scope.avatarAnimationFrames(withDone, 'done')), ['/f/done/1.png'])
})

test('AgentAvatar keeps compact and size <= 20 avatars on static frame 0 without starting 180ms ticker or speculative warming', () => {
  const frames = ['/f/run/1.png', '/f/run/2.png', '/f/run/3.png', '/f/run/4.png']
  const hooks = createHookHarness()
  let intervalStarts = 0
  const warmed = []
  const slice = between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt(')
  const scope = {
    document: { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    window: new EventTarget(),
    navigator: {},
    setInterval() { intervalStarts += 1; return intervalStarts },
    clearInterval() {},
    React: { useRef: hooks.useRef },
    h,
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => ({ loaded: true, error: '', avatars: [{ id: 'gallery/cat', animations: { idle: ['/f/idle/1.png'], running: frames } }] }),
    warmVisibleAvatar: url => { warmed.push(url); return () => {} },
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  for (const props of [
    { size: 20, status: 'running', compact: false },
    { size: 18, status: 'awaiting', compact: true },
    { size: 16, status: 'failed', compact: false },
  ]) {
    hooks.cleanupAll()
    hooks.reset()
    const tree = scope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/cat' } }, ...props })
    assert.equal(tree.props['data-avatar-state'], props.status, 'preserves data-avatar-state')
    assert.equal(tree.children[1].props.className, 'kode-agent-avatar-face')
    assert.equal(tree.children[2].props.className, 'kode-agent-avatar-dot')
    assert.equal(intervalStarts, 0, `size=${props.size} must not start 180ms ticker`)
    assert.equal(warmed.length, 0, `size=${props.size} must not speculatively warm next frame`)
  }

  // Larger avatar (size=32) DOES subscribe to ticker and warms frame 1.
  hooks.cleanupAll()
  hooks.reset()
  scope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/cat' } }, size: 32, status: 'running' })
  assert.equal(intervalStarts, 1)
  assert.deepEqual(warmed, ['/f/run/2.png'])
  hooks.cleanupAll()
})

test('AgentAvatar ticker applies decode backpressure while a frame is pending in pendingImageDecodes', async () => {
  const frames = [
    '/api/kode/avatars/media?avatar=cat&state=running&frame=1&v=1',
    '/api/kode/avatars/media?avatar=cat&state=running&frame=2&v=1',
    '/api/kode/avatars/media?avatar=cat&state=running&frame=3&v=1',
    '/api/kode/avatars/media?avatar=cat&state=running&frame=4&v=1',
  ]
  const hooks = createHookHarness()
  let tickCb = null
  const pendingImages = new Map()
  const requestedUrls = []
  class MockImage {
    set src(url) {
      this._src = url
      requestedUrls.push(url)
      pendingImages.set(url, {
        complete: ok => {
          pendingImages.delete(url)
          if (ok) this.onload?.()
          else this.onerror?.()
        },
      })
    }
    get src() { return this._src }
    decode() { return Promise.resolve() }
  }

  const slice = [
    between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt('),
    between(appearanceSource, '  const ARTWORK_WIDTH_BUCKETS', '  function BackgroundVideo('),
  ].join('\n')
  const scope = {
    URL,
    Image: MockImage,
    document: { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    window: new EventTarget(),
    navigator: {},
    setInterval(cb) { tickCb = cb; return 1 },
    clearInterval() { tickCb = null },
    React: { useRef: hooks.useRef },
    h,
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => ({ loaded: true, error: '', avatars: [{ id: 'cat', animations: { idle: [frames[0]], running: frames } }] }),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  const render = () => {
    hooks.reset()
    return scope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'cat' } }, size: 32, status: 'running' })
  }

  // Initial mount: frame 0 rendered directly via <img>, warmVisibleAvatar starts decoding frame 1.
  const first = render()
  assert.equal(first.children[0].children[0].props.src, frames[0])
  assert.ok(pendingImages.has(frames[1]), 'frame 1 warming in pendingImageDecodes')

  // Simulate frame 0 finishing load via <img onLoad>, while frame 1 is STILL decoding.
  first.children[0].children[0].props.onLoad()
  render()

  // Multiple 180ms ticks while frame 1 is still pending MUST NOT advance to frame 2 or enqueue frame 2/3!
  for (let i = 0; i < 5; i++) {
    tickCb()
    render()
  }
  assert.deepEqual(requestedUrls, [frames[1]], 'no additional frames enqueued while frame 1 decode is in flight')

  // Complete frame 1 decode -> next tick advances to frame 1 (already decoded), then tick advances to frame 2.
  pendingImages.get(frames[1]).complete(true)
  await new Promise(resolve => setImmediate(resolve))
  tickCb()
  const atFrame1 = render()
  assert.equal(atFrame1.children[0].children[0].props.src, frames[1], 'swaps cleanly to decoded frame 1')

  // Advance to frame 2 -> frame 2 starts decoding; ticking while frame 2 is pending must hold at frame 2.
  tickCb()
  render()
  assert.ok(pendingImages.has(frames[2]), 'frame 2 decode started')
  for (let i = 0; i < 4; i++) {
    tickCb()
    render()
  }
  assert.equal(pendingImages.has(frames[3]), false, 'backpressure prevents queueing frame 3 while frame 2 is still decoding')
  pendingImages.get(frames[2]).complete(true)
  await new Promise(resolve => setImmediate(resolve))
  hooks.cleanupAll()
})

test('AgentAvatar recovers from failedStage=2 on status/URL change and performs at most 1 bounded retry on transient error', () => {
  const hooks = createHookHarness()
  const timers = []
  const slice = between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt(')
  const artwork = {
    id: 'gallery/hero',
    url: '/api/kode/avatars/media?avatar=hero&state=idle&frame=1&v=1',
    animations: {
      idle: ['/api/kode/avatars/media?avatar=hero&state=idle&frame=1&v=1'],
      running: [
        '/api/kode/avatars/media?avatar=hero&state=running&frame=1&v=1',
        '/api/kode/avatars/media?avatar=hero&state=running&frame=2&v=1',
        '/api/kode/avatars/media?avatar=hero&state=running&frame=3&v=1',
        '/api/kode/avatars/media?avatar=hero&state=running&frame=4&v=1',
      ],
    },
  }
  const scope = {
    document: { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    window: new EventTarget(),
    navigator: {},
    setInterval() { return 1 },
    clearInterval() {},
    setTimeout(fn, delay) { const entry = { fn, delay, cleared: false }; timers.push(entry); return entry },
    clearTimeout(entry) { if (entry) entry.cleared = true },
    React: { useRef: hooks.useRef },
    h,
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => ({ loaded: true, error: '', avatars: [artwork] }),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  const render = (status = 'idle') => {
    hooks.reset()
    return scope.AgentAvatar({ profile: { type: 'custom', avatar: { id: 'gallery/hero' } }, size: 32, status })
  }

  // 1. Initial load fails -> type='custom' has no typeFallback, so failedStage jumps straight to 2 (PresetIcon).
  const first = render('idle')
  assert.equal(first.children[0].children[0].type, 'img')
  first.children[0].children[0].props.onError()
  const failed = render('idle')
  assert.equal(failed.children[0].children[0].type, 'PresetIcon', 'temporarily falls back to preset icon on error')
  assert.equal(timers.length, 1, 'schedules 1 bounded retry timer')
  assert.equal(timers[0].delay, 1200)

  // 2. Retry timer fires once -> resets failedStage=0 and retries <img>.
  timers[0].fn()
  const retried = render('idle')
  assert.equal(retried.children[0].children[0].type, 'img', 'bounded retry restores <img> attempt')

  // 3. If the retry also fails -> stays on PresetIcon and does NOT schedule a second retry (bounded at 1!).
  retried.children[0].children[0].props.onError()
  const failedAgain = render('idle')
  assert.equal(failedAgain.children[0].children[0].type, 'PresetIcon')
  assert.equal(timers.length, 1, 'never retries more than once for the same status/URL')

  // 4. Status changes (idle -> running) -> immediately resets failedStage=0 instead of staying sticky!
  const recovered = render('running')
  assert.equal(recovered.children[0].children[0].type, 'img', 'status change clears sticky failedStage=2')
  assert.equal(recovered.children[0].children[0].props.src, artwork.animations.running[0])
  hooks.cleanupAll()
})

test('botProfile, avatarObjectForId and AgentAvatar avoid unversioned + versioned double fetch while local library is loading, and fall back on error or remote host', () => {
  const hooks = createHookHarness()
  const avatarState = { avatars: [], loaded: false, error: '' }
  const slice = [
    'let avatarSnapshot = globalThis.__avatarSnapshot',
    between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt('),
    between(fullSource, '  function botProfile(', '  function useBotAvatarStatus('),
    between(fullSource, '  function avatarArtworkById(', '  function resolveProfileWithAvatarRules('),
    'Object.assign(globalThis, { AgentAvatar, botProfile, avatarObjectForId })',
  ].join('\n')
  const scope = {
    __avatarSnapshot: avatarState,
    document: { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    window: new EventTarget(),
    navigator: {},
    setInterval() { return 1 },
    clearInterval() {},
    React: { useRef: hooks.useRef },
    h,
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => avatarState,
    transport: { path: (url, host) => (host && host !== 'local' ? `/remote/${host}${url}` : url) },
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  // 1. While local library is loading (loaded=false, error=''): botProfile & avatarObjectForId omit unversioned url and provide fallbackUrl.
  const bpLoading = plain(scope.botProfile({ agent_type: 'claude', avatar: 'gallery/kanade' }))
  assert.equal(bpLoading.avatar.url, undefined, 'botProfile avoids eager unversioned URL while library is loading')
  assert.match(bpLoading.avatar.fallbackUrl, /avatar=gallery%2Fkanade&state=idle$/)

  const objLoading = plain(scope.avatarObjectForId([], 'gallery/kanade'))
  assert.equal(objLoading.url, undefined, 'avatarObjectForId avoids eager unversioned URL while library is loading')
  assert.match(objLoading.fallbackUrl, /avatar=gallery%2Fkanade&state=idle$/)

  // AgentAvatar on local host does NOT render an unversioned <img> while library is loading (0 premature requests).
  hooks.reset()
  const pendingRender = scope.AgentAvatar({ profile: bpLoading, host: 'local', size: 32, status: 'idle' })
  assert.equal(pendingRender.children[0].children[0], null, 'waits for versioned library URL instead of firing unversioned request')

  // Remote host does NOT wait on local library — renders host-routed fallbackUrl immediately.
  hooks.cleanupAll()
  hooks.reset()
  const remoteRender = scope.AgentAvatar({ profile: bpLoading, host: 'ssh/devbox', size: 32, status: 'idle' })
  assert.equal(remoteRender.children[0].children[0].type, 'img')
  assert.equal(remoteRender.children[0].children[0].props.src, '/remote/ssh/devbox/api/kode/avatars/media?avatar=gallery%2Fkanade&state=idle')

  // 2. Once local library resolves -> single canonical versioned URL!
  hooks.cleanupAll()
  avatarState.loaded = true
  avatarState.avatars = [{
    id: 'gallery/kanade',
    url: '/api/kode/avatars/media?avatar=gallery%2Fkanade&state=idle&frame=1&v=999-123',
    animations: { idle: ['/api/kode/avatars/media?avatar=gallery%2Fkanade&state=idle&frame=1&v=999-123'] },
  }]
  hooks.reset()
  const loadedRender = scope.AgentAvatar({ profile: scope.botProfile({ agent_type: 'claude', avatar: 'gallery/kanade' }), host: 'local', size: 32, status: 'idle' })
  assert.equal(loadedRender.children[0].children[0].props.src, '/api/kode/avatars/media?avatar=gallery%2Fkanade&state=idle&frame=1&v=999-123')

  // 3. If library fails to load (loaded=false, error='network') -> falls back to unversioned URL cleanly!
  hooks.cleanupAll()
  avatarState.loaded = false
  avatarState.avatars = []
  avatarState.error = 'network error'
  hooks.reset()
  const errorRender = scope.AgentAvatar({ profile: scope.botProfile({ agent_type: 'claude', avatar: 'gallery/kanade' }), host: 'local', size: 32, status: 'idle' })
  assert.equal(errorRender.children[0].children[0].type, 'img')
  assert.equal(errorRender.children[0].children[0].props.src, '/api/kode/avatars/media?avatar=gallery%2Fkanade&state=idle')
  hooks.cleanupAll()
})

test('AgentIdentity renders avatar immediately from bot.avatar, workspaceDirectory row, or session avatar hint before useDirectory resolves', () => {
  const hints = new Map()
  let workspaceDir = { current: 'local', hosts: [{ id: 'local', sessions: [] }] }
  let bot = undefined
  let dirData = null
  const scope = {
    h, kodeT,
    AgentAvatar: 'AgentAvatar',
    SessionIdentitySection: ({ children }) => h('section', { className: 'identity-section' }, children),
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    HandoffAction: 'HandoffAction',
    Tooltip: ({ children }) => children,
    Button: 'Button',
    IconEditOutlineRegular: 'edit',
    IconSettingsOutlineRegular: 'settings',
    panelAgentNames: { codex: 'Codex', claude: 'Claude Code', dsh: 'DeepSeek Harness' },
    useDirectory: () => ({ data: dirData }),
    useAvatarStatus: () => undefined,
    useWorkspaceDirectory: () => workspaceDir,
    useBotsData: () => (bot ? { bots: [bot] } : undefined),
    botOfSession: () => bot,
    catalogBlank: () => false,
    peekSessionAvatarHint: (host, sid) => hints.get(`${host}:${sid}`) ?? null,
  }
  vm.runInNewContext(between(fullSource, '  function AgentIdentity(', '  function SessionAvatarMenuItem('), scope)

  const findAvatar = node => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const c of node) { const found = findAvatar(c); if (found) return found } return null }
    if (node.type === 'AgentAvatar') return node
    return findAvatar(node.children)
  }

  // 1. Partner main session with bot.avatar renders full identity + 32px AgentAvatar while useDirectory data is null.
  bot = { id: 'b1', name: '小奏-Kode', avatar: 'gallery/kanade', agent_type: 'claude', main_session_id: 's-partner' }
  const partnerPanel = scope.AgentIdentity({ sessionId: 's-partner', sessions: {}, panel: true })
  const partnerAv = findAvatar(partnerPanel)
  assert.ok(partnerAv, 'partner card mounts AgentAvatar without waiting for useDirectory')
  assert.equal(partnerAv.props.size, 32)
  assert.equal(partnerAv.props.profile.avatar.id, 'gallery/kanade')
  assert.equal(partnerAv.props.profile.name, '小奏-Kode')

  // 2. Ordinary session with workspaceDirectory row renders AgentAvatar immediately before useDirectory resolves.
  bot = undefined
  workspaceDir = {
    current: 'local',
    hosts: [{
      id: 'local',
      sessions: [{
        id: 's-dir',
        running: true,
        agent: { id: 'codex', name: 'Codex', type: 'codex', avatar: { id: 'gallery/gpt', url: '/api/kode/avatars/media?avatar=gallery%2Fgpt&state=idle&frame=1&v=1-1' } },
      }],
    }],
  }
  const dirPanel = scope.AgentIdentity({ sessionId: 's-dir', sessions: {}, panel: true })
  const dirAv = findAvatar(dirPanel)
  assert.ok(dirAv, 'workspaceDirectory session mounts AgentAvatar without waiting for useDirectory')
  assert.equal(dirAv.props.profile.avatar.id, 'gallery/gpt')
  assert.equal(dirAv.props.status, 'running')

  // 3. Session with ONLY a session avatar hint mounts 32px AgentAvatar inside the loading card instead of a blank skeleton avatar.
  workspaceDir = { current: 'local', hosts: [{ id: 'local', sessions: [] }] }
  hints.set('local:s-hint', { host: 'local', sessionId: 's-hint', avatarId: 'gallery/deepseek' })
  const hintPanel = scope.AgentIdentity({ sessionId: 's-hint', sessions: {}, panel: true })
  const hintAv = findAvatar(hintPanel)
  assert.ok(hintAv, 'hint-only session mounts AgentAvatar immediately before useDirectory resolves')
  assert.equal(hintAv.props.size, 32)
  assert.equal(hintAv.props.profile.avatar.id, 'gallery/deepseek')

  // 4. Authoritative currentProfile arrives -> seamlessly updates to final profile.
  dirData = { currentProfile: { id: 'claude', name: 'Claude Code', type: 'claude', avatar: { id: 'gallery/claude-final' } }, types: { claude: { name: 'Claude Code' } } }
  const finalPanel = scope.AgentIdentity({ sessionId: 's-hint', sessions: {}, panel: true })
  assert.equal(findAvatar(finalPanel).props.profile.avatar.id, 'gallery/claude-final')
})

test('useDirectory reuses fresh snapshot.data without firing redundant no-store fetches and silently refreshes stale cache without clearing data', async () => {
  let now = 10000
  let fetchCount = 0
  let nextResponse = { currentProfile: { id: 'codex', name: 'Codex', type: 'codex' }, profiles: [] }
  let failNext = false
  const hooksA = createHookHarness()
  const hooksB = createHookHarness()
  const slice = [
    directorySource.slice(0, directorySource.indexOf('  let RemoteRenderBoundary')),
    between(directorySource, '  const modelPolls = new WeakMap()', '  const catalogBlank'),
    '  const catalogBlank = () => false',
    composerSource.slice(composerSource.indexOf('  function useDirectory(')),
    'Object.assign(globalThis, { directory, useDirectory })',
  ].join('\n')
  const createScope = hooks => ({
    Date: { now: () => now },
    transport: { current: 'local' },
    emptyAvatarSubscribe: () => () => {},
    useSyncExternalStore: (_sub, get) => get(),
    useEffect: hooks.useEffect,
    useRef: hooks.useRef,
    readKodeModelSelection: () => null,
    saveKodeModelSelection() {},
    forgetKodeModelSelection() {},
    kodeSelectionRoute: () => null,
    call: async () => {
      fetchCount += 1
      if (failNext) throw new Error('transient network error')
      return nextResponse
    },
  })
  const scope = createScope(hooksA)
  vm.runInNewContext(slice, scope)
  const sessions = { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { s1: { blank: false } } }) } }

  // 1. Cold mount triggers 1 fetch and populates snapshot.data.
  hooksA.reset()
  scope.useDirectory('s1', sessions, 'local')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCount, 1)
  assert.equal(scope.directory('s1', 'local').getSnapshot().data.currentProfile.id, 'codex')

  // 2. Remount / second consumer within 4s TTL reuses snapshot.data immediately with 0 extra fetches!
  now += 1500
  scope.useEffect = hooksB.useEffect
  scope.useRef = hooksB.useRef
  hooksB.reset()
  const cachedState = scope.useDirectory('s1', sessions, 'local')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cachedState.data.currentProfile.id, 'codex', 'cached data available synchronously on remount')
  assert.equal(fetchCount, 1, 'remount within TTL does not fire redundant no-store request')

  // 3. Stale remount (> 4s) silently refreshes in background; transient failure must NOT clear snapshot.data or set error.
  now += 5000
  failNext = true
  const hooksC = createHookHarness()
  scope.useEffect = hooksC.useEffect
  scope.useRef = hooksC.useRef
  hooksC.reset()
  scope.useDirectory('s1', sessions, 'local')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCount, 2, 'stale remount triggers silent background refresh')
  assert.equal(scope.directory('s1', 'local').getSnapshot().data.currentProfile.id, 'codex', 'existing snapshot.data preserved on silent refresh failure')
  assert.equal(scope.directory('s1', 'local').getSnapshot().error, '', 'silent background refresh error does not disrupt rendered UI')
})

test('sessionTreeStore TTL reuses cached links across session switches in useLinkedSessions and useSessionTreeLinks', async () => {
  let now = 20000
  let fetchCalls = 0
  let serverLinks = [{ parent: 's-main', child: 's-child-1', kind: 'helper', title: 'Child 1', status: 'busy' }]
  const slice = [
    between(subagentsSource, '  const SESSION_TREE_TTL_MS =', '  function LocalSubagentsPill('),
    between(panelSource, '  function useSessionTreeLinks(', '  function useSessionCatalog('),
    'Object.assign(globalThis, { SESSION_TREE_TTL_MS, sessionTreeStore, refreshSessionTree, useLinkedSessions, useSessionTreeLinks })',
  ].join('\n')
  const hooks1 = createHookHarness()
  const scope = {
    Date: { now: () => now },
    document: { hidden: false },
    setInterval: () => 1,
    clearInterval() {},
    useState: hooks1.useState,
    useEffect: hooks1.useEffect,
    fetchHost: async () => {
      fetchCalls += 1
      return { ok: true, json: async () => ({ links: serverLinks }) }
    },
    parseHostJson: async res => res.json(),
  }
  vm.runInNewContext(slice, scope)

  // 1. First mount fetches /api/kode/session-tree once.
  hooks1.reset()
  scope.useLinkedSessions()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 1)
  assert.equal(scope.sessionTreeStore.links.length, 1)

  // 2. Switching sessions remounts useLinkedSessions & useSessionTreeLinks within TTL -> immediately gets cached links with 0 new fetches!
  now += 1000
  const hooks2 = createHookHarness()
  scope.useState = hooks2.useState
  scope.useEffect = hooks2.useEffect
  hooks2.reset()
  const remountedPillLinks = scope.useLinkedSessions()
  const remountedPanelLinks = scope.useSessionTreeLinks()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(remountedPillLinks.length, 1, 'remounted pill immediately renders cached links without hiding')
  assert.equal(remountedPanelLinks.length, 1, 'remounted panel immediately renders cached links')
  assert.equal(fetchCalls, 1, 'no redundant no-store session-tree request within TTL')

  // 3. Past TTL (> 3s) refreshes in background and updates links.
  now += scope.SESSION_TREE_TTL_MS + 500
  serverLinks = [
    ...serverLinks,
    { parent: 's-main', child: 's-child-2', kind: 'helper', title: 'Child 2', status: 'busy' },
  ]
  const hooks3 = createHookHarness()
  scope.useState = hooks3.useState
  scope.useEffect = hooks3.useEffect
  hooks3.reset()
  const staleImmediate = scope.useSessionTreeLinks()
  assert.equal(staleImmediate.length, 1, 'still renders cached snapshot synchronously while refreshing')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 2, 'refreshes in background once TTL expires')
  assert.equal(scope.sessionTreeStore.links.length, 2)
})
