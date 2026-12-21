/** Tests for P0-3 DSH renderer & GPU optimizations:
 * 1. session-appearance.js: 180ms ticker visibilitychange pause/resume, IntersectionObserver offscreen unsubscribe preserving current frame, and graceful degradation without IntersectionObserver.
 * 2. agent-directory.js: bounded LRU `stores` cache that never evicts active subscribers and reclaims/disposes idle entries.
 * 3. session-panel.js: bounded LRU `sessionGitCache` / `sessionGitPresence` caches.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const appearanceSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
const directorySource = await readFile(new URL('../src/agent-client/agent-directory.js', import.meta.url), 'utf8')
const panelSource = await readFile(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')

function createHookHarness() {
  const states = []
  const effects = []
  let sIdx = 0
  let eIdx = 0
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  return {
    useState(initial) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        effects[idx] = { deps, cleanup: fn() }
      }
    },
    reset() { sIdx = 0; eIdx = 0 },
    cleanupAll() { for (const effect of effects) effect?.cleanup?.(); effects.length = 0; states.length = 0 },
  }
}

test('AgentAvatar unsubscribes 180ms ticker when scrolled out of viewport, holds current frame, resumes on re-entry, and pauses while document.hidden', () => {
  const frames = [
    '/api/kode/avatars/media?avatar=gallery%2Fhero&state=running&frame=1&v=1',
    '/api/kode/avatars/media?avatar=gallery%2Fhero&state=running&frame=2&v=1',
    '/api/kode/avatars/media?avatar=gallery%2Fhero&state=running&frame=3&v=1',
    '/api/kode/avatars/media?avatar=gallery%2Fhero&state=running&frame=4&v=1',
  ]
  const docListeners = new Map()
  const document = {
    hidden: false,
    hasFocus: () => true,
    documentElement: { hasAttribute: () => false },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    dispatch(type) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn()
    },
  }
  let reducedMatches = false
  const motionListeners = new Set()
  const window = Object.assign(new EventTarget(), {
    matchMedia: () => ({
      get matches() { return reducedMatches },
      addEventListener(_t, fn) { motionListeners.add(fn) },
      removeEventListener(_t, fn) { motionListeners.delete(fn) },
    }),
  })

  let intervalCb = null
  let intervalId = 0
  let activeIntervals = 0
  let intervalStarts = 0
  let intervalStops = 0
  let ioCallback = null
  let ioObserved = new Set()
  let ioDisconnected = 0
  const element = { id: 'avatar-1' }

  const hooks = createHookHarness()
  const slice = appearanceSource.slice(
    appearanceSource.indexOf('  function avatarAnimationStatus('),
    appearanceSource.indexOf('  async function stageAvatarPrompt('),
  )
  const scope = {
    document,
    window,
    navigator: {},
    setInterval(cb, delay) {
      assert.equal(delay, 180)
      intervalCb = cb
      intervalStarts += 1
      activeIntervals += 1
      return ++intervalId
    },
    clearInterval() {
      intervalCb = null
      intervalStops += 1
      activeIntervals -= 1
    },
    IntersectionObserver: class {
      constructor(cb) { ioCallback = cb }
      observe(el) { ioObserved.add(el) }
      unobserve(el) { ioObserved.delete(el) }
      disconnect() { ioDisconnected += 1; ioObserved.clear() }
    },
    React: { useRef: () => ({ current: element }) },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => ({
      avatars: [{ id: 'gallery/hero', animations: { idle: [frames[0]], running: frames } }],
    }),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  const render = (status = 'running') => {
    hooks.reset()
    return scope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/hero', url: frames[0] } }, status, size: 32 })
  }
  const imgSrc = tree => tree.children[0].children[0].props.src

  // 1. Mounted offscreen (IntersectionObserver not yet intersecting): must NOT start 180ms ticker.
  render()
  assert.equal(ioObserved.has(element), true)
  assert.equal(activeIntervals, 0, 'offscreen avatar does not start 180ms ticker')
  assert.equal(intervalStarts, 0)

  // 2. Scrolls into viewport -> immediately subscribes and starts 180ms ticker.
  ioCallback([{ target: element, isIntersecting: true }])
  let tree = render()
  assert.equal(activeIntervals, 1, 'visible running avatar starts 180ms ticker')
  assert.equal(intervalStarts, 1)
  assert.equal(imgSrc(tree), frames[0])

  // Advance two ticks -> frame 0 -> 1 -> 2.
  intervalCb(); tree = render()
  assert.equal(imgSrc(tree), frames[1])
  intervalCb(); tree = render()
  assert.equal(imgSrc(tree), frames[2])

  // 3. Document hides -> global visibilitychange pauses ticker without unmounting or losing current frame.
  document.hidden = true
  document.dispatch('visibilitychange')
  assert.equal(activeIntervals, 0, 'document.hidden pauses 180ms interval')
  assert.equal(intervalStops, 1)
  tree = render()
  assert.equal(imgSrc(tree), frames[2], 'stays at current frame while hidden')

  // Document becomes visible again -> resumes immediately from current frame.
  document.hidden = false
  document.dispatch('visibilitychange')
  assert.equal(activeIntervals, 1, 'returning to foreground resumes 180ms interval')
  assert.equal(intervalStarts, 2)

  // 4. Scrolls OUT of viewport -> unsubscribes ticker (stops interval) and stays frozen at frame 2!
  ioCallback([{ target: element, isIntersecting: false }])
  tree = render()
  assert.equal(activeIntervals, 0, 'leaving viewport unsubscribes and stops 180ms interval')
  assert.equal(intervalStops, 2)
  assert.equal(imgSrc(tree), frames[2], 'scrolled-out avatar holds current frame instead of resetting to frame 0')

  // 5. Scrolls BACK into viewport -> immediately resumes from frame 2 -> frame 3!
  ioCallback([{ target: element, isIntersecting: true }])
  tree = render()
  assert.equal(activeIntervals, 1, 're-entering viewport immediately resumes 180ms interval')
  assert.equal(intervalStarts, 3)
  assert.equal(imgSrc(tree), frames[2])
  intervalCb(); tree = render()
  assert.equal(imgSrc(tree), frames[3], 'continues smoothly to next frame after re-entering viewport')

  // 6. Reduced-motion disables animation and returns to static frame 0.
  reducedMatches = true
  for (const fn of motionListeners) fn()
  tree = render()
  assert.equal(activeIntervals, 0, 'prefers-reduced-motion stops ticker subscription')
  assert.equal(imgSrc(tree), frames[0], 'prefers-reduced-motion settles on static frame 0')

  // 7. Unmount cleans up IntersectionObserver and disconnects when last avatar leaves.
  hooks.cleanupAll()
  assert.equal(ioObserved.size, 0)
  assert.equal(ioDisconnected, 1, 'shared IntersectionObserver disconnects once no avatars remain observed')
})

test('AgentAvatar gracefully degrades to always subscribed when IntersectionObserver is unavailable', () => {
  const frames = ['/f1.png', '/f2.png', '/f3.png', '/f4.png']
  const document = { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} }
  const window = new EventTarget()
  let intervalCb = null
  let starts = 0
  let stops = 0
  const hooks = createHookHarness()
  const slice = appearanceSource.slice(
    appearanceSource.indexOf('  function avatarAnimationStatus('),
    appearanceSource.indexOf('  async function stageAvatarPrompt('),
  )
  const scope = {
    document,
    window,
    navigator: {},
    setInterval(cb, delay) { assert.equal(delay, 180); intervalCb = cb; starts += 1; return starts },
    clearInterval() { intervalCb = null; stops += 1 },
    React: { useRef: () => ({ current: {} }) },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useAvatarLibrary: () => ({ avatars: [{ id: 'gallery/kit', animations: { idle: [frames[0]], running: frames } }] }),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(slice, scope)

  const render = () => {
    hooks.reset()
    return scope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/kit', url: frames[0] } }, status: 'running', size: 24 })
  }
  const first = render()
  assert.equal(starts, 1, 'without IntersectionObserver, running avatar subscribes immediately')
  assert.equal(first.children[0].children[0].props.src, frames[0])
  intervalCb()
  const second = render()
  assert.equal(second.children[0].children[0].props.src, frames[1], 'ticks through animation frames normally')
  hooks.cleanupAll()
  assert.equal(stops, 1, 'unmount releases ticker cleanly')
})

test('agent-directory stores map enforces LRU cap (MAX_STORES=64), protects active subscribers, and disposes evicted stores', () => {
  const clearedTimers = []
  const scope = {
    transport: { current: 'local' },
    clearTimeout: id => clearedTimers.push(['timeout', id]),
    clearInterval: id => clearedTimers.push(['interval', id]),
    setTimeout: () => 99,
    setInterval: () => 88,
    call: async () => ({}),
    readKodeModelSelection: () => null,
    saveKodeModelSelection() {},
    forgetKodeModelSelection() {},
    kodeSelectionRoute: () => null,
  }
  const slice = [
    directorySource.slice(0, directorySource.indexOf('  let RemoteRenderBoundary')),
    directorySource.slice(directorySource.indexOf('  const modelPolls = new WeakMap()'), directorySource.indexOf('  const catalogBlank')),
    'Object.assign(globalThis, { MAX_STORES, stores, modelPolls, directory, pruneDirectoryStores })',
  ].join('\n')
  vm.runInNewContext(slice, scope)

  assert.equal(scope.MAX_STORES, 64)

  // 1. Create 64 stores; subscribe to s0 and s1 (active subscribers must NEVER be evicted), and touch s2 to make it MRU.
  const created = []
  for (let i = 0; i < 64; i++) created.push(scope.directory(`s-${i}`, 'local'))
  assert.equal(scope.stores.size, 64)

  const unsub0 = created[0].subscribe(() => {})
  const unsub1 = created[1].subscribe(() => {})
  // Attach a fake poll timer to idle s-3 to verify dispose() clears timers on eviction.
  scope.modelPolls.set(created[3], 'poll-s-3')
  // Touch s-2 so it becomes MRU and is NOT evicted before s-3/s-4.
  assert.equal(scope.directory('s-2', 'local'), created[2])

  // 2. Add 10 more idle stores -> total stays capped at 64; s-0 & s-1 survive (active subscribers), s-2 survives (MRU), s-3..s-12 evicted!
  for (let i = 64; i < 74; i++) scope.directory(`s-${i}`, 'local')
  assert.equal(scope.stores.size, 64, 'stores map stays capped at MAX_STORES=64')
  assert.equal(scope.stores.get('local:s-0'), created[0], 'active subscriber s-0 is never evicted')
  assert.equal(scope.stores.get('local:s-1'), created[1], 'active subscriber s-1 is never evicted')
  assert.equal(scope.stores.get('local:s-2'), created[2], 'recently touched s-2 stays in LRU cache')
  assert.equal(scope.stores.has('local:s-3'), false, 'least-recently-used unsubscribed s-3 is evicted')
  assert.equal(scope.stores.has('local:s-12'), false, 'oldest 10 unsubscribed stores are evicted')
  assert.equal(scope.stores.has('local:s-13'), true, 'newer store s-13 remains cached')
  assert.ok(clearedTimers.some(([kind, id]) => kind === 'interval' && id === 'poll-s-3'), 'eviction clears dangling modelPolls interval')

  // 3. If ALL 64 stores + extra stores have active subscribers, NONE are evicted until unsubscribed.
  unsub0()
  unsub1()
  scope.stores.clear()
  const unsubs = []
  for (let i = 0; i < 68; i++) {
    const store = scope.directory(`busy-${i}`, 'local')
    unsubs.push(store.subscribe(() => {}))
  }
  assert.equal(scope.stores.size, 68, 'never evicts stores with active subscribers even above MAX_STORES')

  // Unsubscribing the oldest 4 immediately prunes them back down to MAX_STORES=64.
  for (let i = 0; i < 4; i++) unsubs[i]()
  assert.equal(scope.stores.size, 64, 'unsubscribing excess stores reclaims cache back to MAX_STORES')
  for (let i = 0; i < 4; i++) assert.equal(scope.stores.has(`local:busy-${i}`), false)
  for (let i = 4; i < 68; i++) assert.equal(scope.stores.has(`local:busy-${i}`), true)
  for (let i = 4; i < 68; i++) unsubs[i]()
})

test('session-panel sessionGitCache and sessionGitPresence enforce LRU cap (MAX_GIT_CACHE=64)', () => {
  const slice = panelSource.slice(
    panelSource.indexOf('  const MAX_GIT_CACHE ='),
    panelSource.indexOf('  function SessionProjectLocation('),
  )
  const scope = {}
  vm.runInNewContext(
    `${slice}\nObject.assign(globalThis, { MAX_GIT_CACHE, sessionGitCache, sessionGitPresence, getBoundedCache, setBoundedCache })`,
    scope,
  )

  assert.equal(scope.MAX_GIT_CACHE, 64)

  // Fill to cap (64 entries).
  for (let i = 0; i < 64; i++) {
    scope.setBoundedCache(scope.sessionGitCache, `k-${i}`, { root: `/repo/${i}`, kind: 'primary' })
    scope.setBoundedCache(scope.sessionGitPresence, `p-${i}`, true)
  }
  assert.equal(scope.sessionGitCache.size, 64)
  assert.equal(scope.sessionGitPresence.size, 64)

  // Promote k-0 to MRU via getBoundedCache.
  assert.deepEqual(scope.getBoundedCache(scope.sessionGitCache, 'k-0'), { root: '/repo/0', kind: 'primary' })

  // Insert 5 new entries -> k-1..k-5 evicted, k-0 preserved!
  for (let i = 64; i < 69; i++) {
    scope.setBoundedCache(scope.sessionGitCache, `k-${i}`, { root: `/repo/${i}`, kind: 'worktree' })
    scope.setBoundedCache(scope.sessionGitPresence, `p-${i}`, false)
  }
  assert.equal(scope.sessionGitCache.size, 64, 'sessionGitCache stays capped at 64')
  assert.equal(scope.sessionGitPresence.size, 64, 'sessionGitPresence stays capped at 64')
  assert.equal(scope.sessionGitCache.has('k-0'), true, 'recently accessed k-0 survives LRU eviction')
  for (let i = 1; i <= 5; i++) assert.equal(scope.sessionGitCache.has(`k-${i}`), false, `LRU entry k-${i} evicted`)
  assert.equal(scope.sessionGitCache.has('k-6'), true)
  assert.equal(scope.sessionGitCache.has('k-68'), true)
})
