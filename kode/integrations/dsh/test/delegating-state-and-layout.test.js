import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const between = (from, to) => {
  const start = source.indexOf(from)
  assert.ok(start >= 0, from)
  const end = source.indexOf(to, start)
  assert.ok(end > start, `${from} .. ${to}`)
  return source.slice(start, end)
}
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const plain = value => JSON.parse(JSON.stringify(value))

function makeFrames(prefix, count) {
  return Array.from({ length: count }, (_, index) => `/frames/${prefix}/${index}.png`)
}

test('avatarAnimationStatus and avatarAnimationFrames implement Scheme B 4-frame slicing with safe fallbacks', () => {
  const scope = {}
  vm.runInNewContext(between('  function avatarAnimationStatus(', '  const avatarAnimationListeners'), scope)

  assert.equal(scope.avatarAnimationStatus('running'), 'running')
  assert.equal(scope.avatarAnimationStatus('delegating'), 'delegating')
  assert.equal(scope.avatarAnimationStatus('awaiting'), 'awaiting')
  assert.equal(scope.avatarAnimationStatus('failed'), 'error')
  assert.equal(scope.avatarAnimationStatus('error'), 'error')
  assert.equal(scope.avatarAnimationStatus('idle'), 'idle')

  const fullArtwork = {
    animations: {
      idle: makeFrames('idle', 12),
      running: makeFrames('run', 24),
      awaiting: makeFrames('await', 16),
      error: makeFrames('err', 12),
    },
  }
  // delegating uses running/03 slice(8, 12); running reclaims running/01 slice(0, 4).
  // awaiting / failed / error are evenly sampled to at most 4 frames (preserving first & last semantic frames).
  // done stays on static frame 0 (idle[0] when no dedicated done frames exist).
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'delegating')), makeFrames('run', 24).slice(8, 12))
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'running')), makeFrames('run', 24).slice(0, 4))
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'awaiting')), [
    '/frames/await/0.png',
    '/frames/await/5.png',
    '/frames/await/10.png',
    '/frames/await/15.png',
  ])
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'failed')), [
    '/frames/err/0.png',
    '/frames/err/4.png',
    '/frames/err/7.png',
    '/frames/err/11.png',
  ])
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'error')), [
    '/frames/err/0.png',
    '/frames/err/4.png',
    '/frames/err/7.png',
    '/frames/err/11.png',
  ])
  assert.deepEqual(plain(scope.avatarAnimationFrames(fullArtwork, 'done')), ['/frames/idle/0.png'])

  // Safe fallback when custom artwork has fewer than 12 running frames or no running frames at all.
  const shortRunning = { animations: { idle: makeFrames('idle', 6), running: makeFrames('run', 6), awaiting: makeFrames('await', 4) } }
  assert.deepEqual(plain(scope.avatarAnimationFrames(shortRunning, 'delegating')), makeFrames('run', 6).slice(0, 4))
  assert.deepEqual(plain(scope.avatarAnimationFrames(shortRunning, 'running')), makeFrames('run', 6).slice(0, 4))

  const tinyRunning = { animations: { idle: makeFrames('idle', 6), running: makeFrames('run', 2), awaiting: makeFrames('await', 4) } }
  assert.deepEqual(plain(scope.avatarAnimationFrames(tinyRunning, 'delegating')), makeFrames('run', 2))
  assert.deepEqual(plain(scope.avatarAnimationFrames(tinyRunning, 'running')), makeFrames('await', 4))

  const idleOnly = { animations: { idle: makeFrames('idle', 6) } }
  assert.deepEqual(plain(scope.avatarAnimationFrames(idleOnly, 'delegating')), makeFrames('idle', 6).slice(0, 4))
  assert.deepEqual(plain(scope.avatarAnimationFrames(idleOnly, 'running')), ['/frames/idle/0.png', '/frames/idle/2.png', '/frames/idle/3.png', '/frames/idle/5.png'])
  assert.deepEqual(plain(scope.avatarAnimationFrames(idleOnly, 'failed')), ['/frames/idle/0.png', '/frames/idle/2.png', '/frames/idle/3.png', '/frames/idle/5.png'])
  assert.deepEqual(plain(scope.avatarAnimationFrames(idleOnly, 'done')), ['/frames/idle/0.png'])
})

test('AgentAvatar drives delegating at 360ms (every 2 ticks) on the single 180ms ticker and honors visibility/reduced-motion/offscreen guards', () => {
  let tickCallback
  let intervalCalls = 0
  let clearCalls = 0
  const docListeners = new Map()
  const doc = {
    hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }
  let reducedMatches = false
  const motionListeners = new Set()
  const motionMedia = {
    get matches() { return reducedMatches },
    addEventListener(_type, fn) { motionListeners.add(fn) },
    removeEventListener(_type, fn) { motionListeners.delete(fn) },
  }
  let ioCallback
  class MockIntersectionObserver {
    constructor(cb) { ioCallback = cb }
    observe() {}
    disconnect() { ioCallback = undefined }
  }

  const stateSlots = []
  let stateCursor = 0
  let effectRecords = []
  let effectCursor = 0
  const artwork = {
    id: 'kanade',
    animations: {
      idle: makeFrames('idle', 12),
      running: makeFrames('run', 24),
      awaiting: makeFrames('await', 8),
      error: makeFrames('err', 4),
    },
  }
  const scope = {
    document: doc,
    window: Object.assign(new EventTarget(), { matchMedia: () => motionMedia }), navigator: {},
    IntersectionObserver: MockIntersectionObserver,
    setInterval(fn, ms) {
      assert.equal(ms, 180, 'only the single 180ms shared ticker may be used')
      intervalCalls++
      tickCallback = fn
      return intervalCalls
    },
    clearInterval() { clearCalls++; tickCallback = undefined },
    React: { useRef: initial => ({ current: initial ?? { nodeType: 1 } }) },
    h,
    transport: null,
    IconAgentPresetOutlineRegular: 'preset',
    FishLogo: 'fish',
    useAvatarLibrary: () => ({ avatars: [artwork] }),
    useState(initial) {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      return [stateSlots[idx], next => {
        stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
      }]
    },
    useEffect(fn, deps) {
      const idx = effectCursor++
      const prev = effectRecords[idx]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        effectRecords[idx] = { deps, cleanup: fn() }
      }
    },
  }
  vm.runInNewContext(between('  const emptyAvatarStatuses', '  async function stageAvatarPrompt'), scope)

  const render = status => {
    stateCursor = 0
    effectCursor = 0
    return scope.AgentAvatar({ profile: { avatar: { id: 'kanade' } }, status, size: 24, preview: false })
  }

  // First render registers IntersectionObserver; entering viewport starts moving=true and subscribes to the shared 180ms timer.
  render('delegating')
  ioCallback([{ isIntersecting: true }])
  render('delegating')
  let el = render('delegating')
  assert.equal(intervalCalls, 1, 'starts the shared 180ms timer once')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/8.png', 'starts on frame 0 of running[8..12]')

  // Tick 1 (180ms): stays on frame 0.
  tickCallback()
  el = render('delegating')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/8.png', 'tick 1 holds frame 0 (360ms cadence)')

  // Tick 2 (360ms): advances to frame 1.
  tickCallback()
  el = render('delegating')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/9.png', 'tick 2 advances to frame 1')

  // Tick 3 (540ms): holds frame 1; Tick 4 (720ms): advances to frame 2.
  tickCallback()
  assert.equal(render('delegating').children[0].children[0].props.src, '/frames/run/9.png')
  tickCallback()
  assert.equal(render('delegating').children[0].children[0].props.src, '/frames/run/10.png')

  // Leaving viewport unsubscribes and stops the timer.
  ioCallback([{ isIntersecting: false }])
  render('delegating')
  el = render('delegating')
  assert.equal(clearCalls, 1, 'off-screen delegating avatar unsubscribes and clears the shared timer')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/10.png', 'holds the current frame when paused')

  // Back in viewport resumes from the held frame; reduced motion freezes at frame 0.
  ioCallback([{ isIntersecting: true }])
  render('delegating')
  render('delegating')
  assert.equal(intervalCalls, 2)
  tickCallback()
  tickCallback()
  assert.equal(render('delegating').children[0].children[0].props.src, '/frames/run/11.png', 'resumes from the held frame')
  reducedMatches = true
  for (const fn of motionListeners) fn()
  render('delegating')
  el = render('delegating')
  assert.equal(clearCalls, 2, 'prefers-reduced-motion stops the ticker')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/8.png', 'reduced-motion locks frame 0')

  // Re-enable motion and verify running uses running[0..4] at 180ms (1 tick per frame).
  reducedMatches = false
  for (const fn of motionListeners) fn()
  render('running')
  el = render('running')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/0.png')
  tickCallback()
  el = render('running')
  assert.equal(el.children[0].children[0].props.src, '/frames/run/1.png', 'running advances every 180ms tick')

  // Cleanup effects.
  for (const rec of effectRecords) rec?.cleanup?.()
})

test('workspace status only reflects direct main-agent states while global status preserves delegating priority', () => {
  const scope = { kodeT }
  vm.runInNewContext(`${between('  const avatarStateRank', '  function SessionStatusAvatars')}\nthis.__avatarStateRank = avatarStateRank`, scope)

  assert.deepEqual(plain(scope.__avatarStateRank), { delegating: 1, ongoing: 2, done: 3, awaiting: 4 })
  assert.equal(scope.preferredAvatarState('delegating'), 'delegating')
  assert.equal(scope.preferredAvatarState('delegating', 'ongoing'), 'ongoing')
  assert.equal(scope.preferredAvatarState('delegating', 'ongoing', 'done'), 'done')
  assert.equal(scope.preferredAvatarState('delegating', 'ongoing', 'done', 'awaiting'), 'awaiting')

  // Workspace dot ignores delegating and excludes all child sessions (ongoing/done/awaiting),
  // whether in the same workspace or a cross-worktree workspace.
  const sameWsStates = new Map([['parent', 'delegating'], ['child', 'ongoing']])
  const foldedMap = new Map([['child', 'parent']])
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent', 'child'], sameWsStates, foldedMap)), { ongoing: 0, done: 0, awaiting: 0 })
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent'], sameWsStates, foldedMap)), { ongoing: 0, done: 0, awaiting: 0 })
  assert.deepEqual(plain(scope.workspaceStatusSummary(['child'], sameWsStates, foldedMap)), { ongoing: 0, done: 0, awaiting: 0 })

  // Child awaiting or done must NOT bubble into the workspace status dot either.
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent', 'child'], new Map([['parent', 'delegating'], ['child', 'awaiting']]), foldedMap)), { ongoing: 0, done: 0, awaiting: 0 })
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent', 'child'], new Map([['child', 'done']]), foldedMap)), { ongoing: 0, done: 0, awaiting: 0 })

  // Independent top-level/main sessions in the same workspace still drive the workspace dot.
  const mixedStates = new Map([['parent', 'delegating'], ['child', 'awaiting'], ['other', 'ongoing']])
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent', 'child', 'other'], mixedStates, foldedMap)), { ongoing: 1, done: 0, awaiting: 0 })

  // Main session's own direct state is preserved while linked child states are ignored.
  const mainDoneChildAwait = new Map([['parent', 'done'], ['child', 'awaiting']])
  assert.deepEqual(plain(scope.workspaceStatusSummary(['parent', 'child'], mainDoneChildAwait, foldedMap)), { ongoing: 0, done: 1, awaiting: 0 })

  // Global activity: only a parent delegating to its linked running child -> global state is delegating!
  const data = { current: 'local', hosts: [{ id: 'local', sessions: [{ id: 'parent' }, { id: 'child' }] }] }
  const live = new Map([['parent', { running: false }], ['child', { running: true }]])
  const links = [{ parent: 'parent', child: 'child' }]
  const gPure = scope.globalSessionActivity(data, { byId: {} }, live, [], links)
  assert.equal(gPure.state, 'delegating')
  assert.deepEqual(plain(gPure.counts), { delegating: 1, ongoing: 0, done: 0, awaiting: 0 })
  assert.equal(gPure.label, '全局：1 个会话委派中')

  // Global activity: child awaiting/done/ongoing are completely ignored from direct notch counts,
  // while the parent keeps delegating (violet) whenever a child is working (running or awaiting).
  const liveAwait = new Map([['parent', { running: false }], ['child', { running: false, pendingInteraction: { kind: 'approval' } }]])
  const gAwait = scope.globalSessionActivity(data, { byId: {} }, liveAwait, [], links)
  assert.equal(gAwait.state, 'delegating')
  assert.deepEqual(plain(gAwait.counts), { delegating: 1, ongoing: 0, done: 0, awaiting: 0 })

  // Child done (completionUnread) alone never turns the notch green.
  const liveChildDone = new Map([['parent', { running: false }], ['child', { running: false, completionUnread: true }]])
  const gChildDone = scope.globalSessionActivity(data, { byId: {} }, liveChildDone, [], links)
  assert.equal(gChildDone.state, 'idle')
  assert.deepEqual(plain(gChildDone.counts), { delegating: 0, ongoing: 0, done: 0, awaiting: 0 })

  // Parent just finished its dispatch turn (completionUnread: true -> directState: done) while child is still working:
  // single-session priority awaiting > ongoing > delegating > done preserves parent's delegating violet aura.
  const liveParentDispatchDone = new Map([
    ['parent', { running: false, completionUnread: true }],
    ['child', { running: true }],
  ])
  const gParentDispatchDone = scope.globalSessionActivity(data, { byId: {} }, liveParentDispatchDone, [], links)
  assert.equal(gParentDispatchDone.state, 'delegating')
  assert.deepEqual(plain(gParentDispatchDone.counts), { delegating: 1, ongoing: 0, done: 0, awaiting: 0 })

  // CamelCase parentSessionId (from catalog.byId / workspace-directory) and origin:'subagent' are recognized as children.
  const camelChildRows = {
    parent: {},
    camelRunning: { parentSessionId: 'parent' },
    camelDone: { parentSessionId: 'parent' },
    camelAwait: { parentSessionId: 'parent' },
    orphanSub: { origin: 'subagent' },
  }
  const collectedChildren = scope.collectChildSessionIds(camelChildRows, [], null)
  assert.deepEqual([...collectedChildren].sort(), ['camelAwait', 'camelDone', 'camelRunning', 'orphanSub'])

  const gCamelDoneAndSub = scope.globalSessionActivity(
    { current: 'local', hosts: [{ id: 'local', sessions: [{ id: 'parent' }] }] },
    { byId: { parent: {}, camelDone: { parentSessionId: 'parent' }, orphanSub: { origin: 'subagent' } } },
    new Map([
      ['parent', { running: false }],
      ['camelDone', { running: false, completionUnread: true }],
      ['orphanSub', { running: true, pendingInteraction: { kind: 'approval' } }],
    ]),
    [],
    [],
  )
  assert.equal(gCamelDoneAndSub.state, 'idle')
  assert.deepEqual(plain(gCamelDoneAndSub.counts), { delegating: 0, ongoing: 0, done: 0, awaiting: 0 })

  const gCamelRunning = scope.globalSessionActivity(
    { current: 'local', hosts: [{ id: 'local', sessions: [{ id: 'parent' }] }] },
    { byId: { parent: {}, camelRunning: { parentSessionId: 'parent' } } },
    new Map([
      ['parent', { running: false, completionUnread: true }],
      ['camelRunning', { running: true }],
    ]),
    [],
    [],
  )
  assert.equal(gCamelRunning.state, 'delegating')
  assert.deepEqual(plain(gCamelRunning.counts), { delegating: 1, ongoing: 0, done: 0, awaiting: 0 })

  // Multi-hop descendant (parent -> child -> grandchild): idle child + running grandchild maps delegating to top-level parent
  // while both child and grandchild are ignored from direct counts.
  const chainData = { current: 'local', hosts: [{ id: 'local', sessions: [{ id: 'parent' }, { id: 'child' }, { id: 'grandchild' }] }] }
  const chainLive = new Map([
    ['parent', { running: false, completionUnread: true }],
    ['child', { running: false, completionUnread: true }],
    ['grandchild', { running: true }],
  ])
  const chainLinks = [{ parent: 'parent', child: 'child' }, { parent: 'child', child: 'grandchild' }]
  const gChain = scope.globalSessionActivity(chainData, { byId: {} }, chainLive, [], chainLinks)
  assert.equal(gChain.state, 'delegating')
  assert.deepEqual(plain(gChain.counts), { delegating: 1, ongoing: 0, done: 0, awaiting: 0 })

  // Global activity: independent ongoing session outranks delegating.
  const dataMixed = { current: 'local', hosts: [{ id: 'local', sessions: [{ id: 'parent' }, { id: 'child' }, { id: 'solo' }] }] }
  const liveMixed = new Map([['parent', { running: false }], ['child', { running: true }], ['solo', { running: true }]])
  const gMixed = scope.globalSessionActivity(dataMixed, { byId: {} }, liveMixed, [], links)
  assert.equal(gMixed.state, 'ongoing')
  assert.deepEqual(plain(gMixed.counts), { delegating: 1, ongoing: 1, done: 0, awaiting: 0 })
  assert.equal(gMixed.label, '全局：1 个会话正在运行 · 1 个会话委派中')
})

test('SessionStatusAvatars keeps parent row avatar delegating while workspace dot uses only direct main-agent states', () => {
  const renderAvatars = (props, domRows) => {
    const root = {
      current: {
        querySelectorAll: sel => sel.includes('workspace:')
          ? domRows.workspaces
          : sel.includes('session:')
            ? domRows.sessions
            : [],
      },
    }
    const stateValues = [[], []]
    let cursor = 0
    const scope = {
      kodeT,
      React: { Fragment: 'fragment' },
      h,
      AgentAvatar: 'avatar',
      createPortal: (element, seat) => ({ ...element, seat }),
      MutationObserver: class { observe() {} disconnect() {} },
      useEffect: fn => fn(),
      useState: () => {
        const idx = cursor++
        return [stateValues[idx], next => { stateValues[idx] = typeof next === 'function' ? next(stateValues[idx]) : next }]
      },
    }
    vm.runInNewContext(between('  const avatarStateRank', '  function FederatedWorkspaceBrowser'), scope)
    scope.SessionStatusAvatars({ ...props, root })
    cursor = 0
    return scope.SessionStatusAvatars({ ...props, root })
  }

  const wsSeat1 = { id: 'ws1', setAttribute() {}, removeAttribute() {} }
  const wsSeat2 = { id: 'ws2', setAttribute() {}, removeAttribute() {} }
  const parentSeat = { id: 'parent', setAttribute() {}, removeAttribute() {} }
  const domRows = {
    workspaces: [
      { getAttribute: () => 'workspace:ws1', firstElementChild: wsSeat1 },
      { getAttribute: () => 'workspace:ws2', firstElementChild: wsSeat2 },
    ],
    sessions: [
      { getAttribute: () => 'session:parent', firstElementChild: parentSeat },
    ],
  }

  // 1. Idle parent + working/awaiting/done children (same workspace, cross-worktree, subagent):
  //    parent session row avatar STILL shows delegating, while NEITHER workspace shows a status dot.
  for (const childStatus of [
    { running: true },
    { running: false, pendingInteraction: { kind: 'approval' } },
    { running: false, completionUnread: true },
  ]) {
    const tree = renderAvatars({
      rows: {
        parent: { agent: { type: 'codex' } },
        child: { agent: { type: 'codex' } },
        crossChild: { agent: { type: 'codex' } },
        sub: { origin: 'subagent', agent: { type: 'codex' } },
      },
      workspaces: [
        { workspaceId: 'ws1', sessionIds: ['parent', 'child', 'sub'] },
        { workspaceId: 'ws2', sessionIds: ['crossChild'] },
      ],
      statuses: new Map([
        ['parent', { running: false }],
        ['child', childStatus],
        ['crossChild', childStatus],
        ['sub', childStatus],
      ]),
      links: [
        { parent: 'parent', child: 'child' },
        { parent: 'parent', child: 'crossChild' },
      ],
    }, domRows)
    const wsDots = tree.children.filter(node => node?.props?.className === 'kode-workspace-status')
    assert.equal(wsDots.length, 0, 'child activity alone never lights up workspace status dots')
    const parentOverlay = tree.children.find(node => node?.props?.className === 'kode-status-avatar-overlay' && node.seat === parentSeat)
    if (childStatus.running || childStatus.pendingInteraction) {
      assert.ok(parentOverlay, 'parent row avatar keeps its delegating overlay when child is working')
      assert.equal(parentOverlay.children[0].props['data-status'], 'delegating')
      assert.equal(parentOverlay.children[0].children[0].props.status, 'delegating')
    }
  }

  // 2. Main agent itself is ongoing while its child is awaiting:
  //    workspace dot reflects ONLY the main agent's ongoing state (never child's awaiting).
  const mainOngoingTree = renderAvatars({
    rows: {
      parent: { agent: { type: 'codex' } },
      child: { agent: { type: 'codex' } },
      crossChild: { agent: { type: 'codex' } },
    },
    workspaces: [
      { workspaceId: 'ws1', sessionIds: ['parent', 'child'] },
      { workspaceId: 'ws2', sessionIds: ['crossChild'] },
    ],
    statuses: new Map([
      ['parent', { running: true }],
      ['child', { running: false, pendingInteraction: { kind: 'approval' } }],
      ['crossChild', { running: true }],
    ]),
    links: [
      { parent: 'parent', child: 'child' },
      { parent: 'parent', child: 'crossChild' },
    ],
  }, domRows)
  const wsDots = mainOngoingTree.children.filter(node => node?.props?.className === 'kode-workspace-status')
  assert.equal(wsDots.length, 1, 'only ws1 with an active main session gets a workspace dot')
  assert.equal(wsDots[0].seat, wsSeat1)
  assert.equal(wsDots[0].props['data-status'], 'ongoing')
  assert.equal(wsDots[0].props['aria-label'], '1 个会话进行中')
  assert.equal(wsDots[0].props.title, '1 个会话进行中')

  // 3. Main agent done/awaiting priority works normally, and foldedChildParents also excludes children.
  const mainPriorityTree = renderAvatars({
    rows: {
      parent: { agent: { type: 'codex' } },
      otherMain: { agent: { type: 'codex' } },
      foldedOnly: { agent: { type: 'codex' } },
    },
    workspaces: [
      { workspaceId: 'ws1', sessionIds: ['parent', 'otherMain'] },
      { workspaceId: 'ws2', sessionIds: ['foldedOnly'] },
    ],
    statuses: new Map([
      ['parent', { running: false, completionUnread: true }],
      ['otherMain', { running: false, pendingInteraction: { kind: 'question' } }],
      ['foldedOnly', { running: false, pendingInteraction: { kind: 'approval' } }],
    ]),
    foldedChildParents: new Map([['foldedOnly', 'parent']]),
  }, domRows)
  const priorityDots = mainPriorityTree.children.filter(node => node?.props?.className === 'kode-workspace-status')
  assert.equal(priorityDots.length, 1)
  assert.equal(priorityDots[0].seat, wsSeat1)
  assert.equal(priorityDots[0].props['data-status'], 'awaiting')
  assert.equal(priorityDots[0].props['aria-label'], '1 个会话等待审核 · 1 个会话已完成')
})

test('BotsSidebarSection shows aggregate blue > violet activity dot when collapsed without numeric badges', () => {
  const storage = new Map([['kode.dsh.botsCollapsed', '1']])
  let bots = [{ id: 'b1', name: '小奏', main_session_id: 'm1', sessions: [{ id: 'm1' }, { id: 'c1' }] }]
  let statuses = new Map([['m1', { running: false }], ['c1', { running: true }]])
  let watches = { runs: [] }
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const scope = {
    kodeT, h,
    IconChevronDownOutlineRegular: 'chevron',
    IconPlusOutlineRegular: 'plus',
    BotsNest: 'roster',
    BotAvatar: 'avatar',
    companionIcon: () => 'heart',
    pendingBadges: { approval: { label: '待确认', title: '待确认' } },
    PendingBadge: 'pending',
    useSyncExternalStore: (_, read) => read(),
    useBots: () => ({ data: { bots } }),
    useWatches: () => ({ data: watches }),
    emptyAvatarStatuses: new Map(),
    avatarContext: {
      get: name => name === 'uiSession' ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } } : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    },
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
  }
  vm.runInNewContext(`${statusSource}\n${between('  function useActivePanelId(', '  function botChildSessions(')}
${between('  const BOTS_COLLAPSED_KEY', '  function botBannerStyle(')}`, scope)

  // Wide collapsed group header shows the violet double-core delegating dot.
  const wideCollapsed = scope.BotsSidebarSection({ wide: true })
  const headerDot = findAll(wideCollapsed, n => n?.props?.className === 'kode-bots-activity-dot')[0]
  assert.equal(headerDot?.props?.['data-status'], 'delegating')
  assert.equal(headerDot?.props?.title, '1 位伙伴委派中')

  // Adding an ongoing partner promotes the dot to blue (ongoing > delegating).
  bots = [
    ...bots,
    { id: 'b2', name: '菲伦', main_session_id: 'm2', sessions: [{ id: 'm2' }] },
  ]
  statuses = new Map([['m1', { running: false }], ['c1', { running: true }], ['m2', { running: true }]])
  const wideMixed = scope.BotsSidebarSection({ wide: true })
  const mixedDot = findAll(wideMixed, n => n?.props?.className === 'kode-bots-activity-dot')[0]
  assert.equal(mixedDot?.props?.['data-status'], 'ongoing')
  assert.equal(mixedDot?.props?.title, '1 位伙伴进行中 · 1 位伙伴委派中')

  // Numeric unread badge takes precedence over activity dot (no conflict).
  bots = [{ ...bots[0], notification_unread: 3 }, bots[1]]
  const wideBadge = scope.BotsSidebarSection({ wide: true })
  assert.equal(findAll(wideBadge, n => n?.props?.className === 'kode-bots-activity-dot').length, 0)
  const badge = findAll(wideBadge, n => n?.props?.className === 'kode-bot-badge')[0]
  assert.equal(badge?.children?.[0], '3')
})

test('Scheme B violet double-core dot styles stay on partner sidebar and usage-island while workspace status omits delegating', () => {
  const styles = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
  assert.doesNotMatch(styles, /\.kode-workspace-status\[data-status=delegating\]/)
  assert.match(styles, /\.kode-bots-activity-dot\[data-status=delegating\]\{--kode-ws-violet:#7c3aed;--kode-ws-violet-core:#ffffff;background:var\(--kode-ws-violet\);animation:kode-workspace-delegating-calm 2800ms ease-in-out infinite\}/)
  assert.match(styles, /body\[data-ds-dark-theme\] \.kode-bots-activity-dot\[data-status=delegating\]\{--kode-ws-violet:#a78bfa;--kode-ws-violet-core:#ede9fe\}/)
  assert.match(styles, /\.kode-bots-activity-dot\[data-status=delegating\]::before\{content:"";width:2\.2px;height:2\.2px;border-radius:50%;corner-shape:round;background:var\(--kode-ws-violet-core\)\}/)
  assert.match(styles, /@keyframes kode-workspace-delegating-calm\{0%,100%\{opacity:\.94\}50%\{opacity:\.52\}\}/)
  assert.match(styles, /@media\(prefers-reduced-motion:reduce\)\{[^}]*\.kode-workspace-status\[data-status\],\.kode-bots-activity-dot\[data-status\]/)

  const islandCss = readFileSync(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8')
  assert.doesNotMatch(islandCss, /\.kode-island-host>i\b/)
  assert.doesNotMatch(islandCss, /\.kode-n1-top-dot\b/)
  assert.match(islandCss, /:is\(\.kode-token-notch,\.kode-n1-top-strip\)\[data-state=delegating\]>\.kode-notch-aura-rim::before\{[^}]*kode-notch-aura-stream 2\.1s linear infinite/)
  assert.match(islandCss, /:is\(\.kode-token-notch,\.kode-n1-top-strip\)\[data-state=delegating\]>\.kode-notch-aura-wash::before\{[^}]*kode-notch-aura-stream-wash 2\.1s linear infinite/)
  assert.doesNotMatch(islandCss, /kode-notch-aura-stream-dual/)
})

test('Module 2: BotSettings unifies all 6 tabs to 940px, eliminates background preview whitespace, and softens sticky topbar', () => {
  const styles = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')

  // 1. Unified 940px width across all 6 tabs; no is-wide-tab or 640px run-form cap.
  assert.match(styles, /\.kode-bot-settings\{[^}]*max-width:940px;/)
  assert.match(styles, /\.kode-bot-settings-view \.kode-settings-page\.kode-bot-settings\{max-width:940px;/)
  assert.doesNotMatch(styles, /\.is-wide-tab/)
  assert.doesNotMatch(styles, /\.kode-bot-run-form\{[^}]*max-width:640px/)
  assert.match(styles, /\.kode-bot-run-form\{display:flex;flex-direction:column;gap:16px;width:100%\}/)

  // Verify BotSettingsPage renders all 6 tabs with identical root className (no is-wide-tab).
  const state = []
  let cursor = 0
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT, useEffect() {},
    useState(initial) {
      const idx = cursor++
      if (!(idx in state)) state[idx] = typeof initial === 'function' ? initial() : initial
      return [state[idx], value => { state[idx] = value }]
    },
    useRef(initial) {
      const idx = cursor++
      return state[idx] ??= { current: initial }
    },
    useWatches: () => ({}),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    botBannerStyle: (_lib, bot) => (bot?.banner === 'preset:aurora' ? { kind: 'gradient', css: 'linear-gradient(120deg, #111, #222)' } : null),
    botsCall: async () => ({}),
    storedBotFields: bot => bot,
    normalizeBotSettingsTab: tab => tab,
    ceilingLabel: () => '常规',
    Button: 'Button', SelectField: 'SelectField', SettingsTag: 'SettingsTag', BotModelPicker: 'BotModelPicker',
    BotWorkspacePicker: 'BotWorkspacePicker', BotSkillsPanel: 'BotSkillsPanel', BotTonePicker: 'BotTonePicker',
    BotAppearanceInline: 'BotAppearanceInline', BotBannerCard: 'BotBannerCard', BotConnectorsPanel: 'BotConnectorsPanel',
    BotsKanbanBoard: 'BotsKanbanBoard', BotWatches: 'BotWatches',
    BotAvatar: 'BotAvatar', Failure: 'Failure', BOT_CEILINGS: [],
  }
  vm.runInNewContext(between('  function sortedBotWorkspaces', '  function storedBotFields') +
    between('  const BOT_OUTBOUND', '  // Where bots without'), scope)
  for (const tab of ['identity', 'appearance', 'runtime', 'connectors', 'automation', 'skills']) {
    state.length = 0
    cursor = 0
    const root = scope.BotSettingsPage({
      bot: { id: 'b1', name: '小奏', backend_key: 'claude', banner: 'preset:aurora' },
      data: { agents: [], workspaces: [], tone_presets: [] },
      initialTab: tab,
    })
    assert.equal(root.props.className, 'kode-settings-page kode-agent-settings kode-bot-settings', `tab ${tab} uses unified width class`)
    const header = root.children[0]
    assert.match(header.props.className, /\bhas-banner\b.*\bis-gradient\b/, 'topbar renders partner banner directly')
    assert.ok(header.props.style?.['--kode-bot-banner-bg'], 'topbar receives banner css variable')
  }

  // 2. Background preview keeps full natural aspect height without 16/9 crop or 240px clamp.
  assert.doesNotMatch(styles, /\.kode-bot-appearance-inline \.kode-avatar-preview\{aspect-ratio:16\/9\}/)
  assert.doesNotMatch(styles, /\.kode-avatar-preview[^}]*max-height:min\(240px,28vh\)/)
  assert.doesNotMatch(styles, /\.kode-avatar-preview>img,\.kode-avatar-preview>video\{[^}]*max-height:min\(240px,28vh\)/)
  assert.match(styles, /\.kode-avatar-preview\[data-has-background=true\]\{display:block;min-height:0\}/)
  assert.match(styles, /\.kode-avatar-preview>img,\.kode-avatar-preview>video\{display:block;width:100%;height:auto;object-fit:contain\}/)
  assert.match(styles, /\.kode-bot-appearance-inline \.kode-avatar-preview\[data-has-background=true\]>img,\.kode-bot-appearance-inline \.kode-avatar-preview\[data-has-background=true\]>video\{width:100%;height:auto;object-fit:contain\}/)

  // 3. Topbar uses frosted rounded card styling with direct banner support, and composer is hidden in partner settings.
  assert.doesNotMatch(styles, /\.kode-bot-settings-topbar\{[^}]*margin:0 -8px/)
  assert.doesNotMatch(styles, /\.kode-bot-settings-topbar\{[^}]*--dsw-alias-bg-base\) 90%/)
  assert.match(styles, /\.kode-bot-settings-topbar\{[^}]*border-radius:12px;[^}]*background:color-mix\(in srgb,var\(--dsw-alias-bg-module-platform\) 58%,transparent\);backdrop-filter:blur\(12px\)/)
  assert.match(styles, /\[data-conversation-scroll\]:has\(\.kode-bot-settings-view\)>\[data-composer-seat\]\{display:none\}/)
  assert.doesNotMatch(between('  function BotBannerCard(', '  function BotSettingsPage('), /kode-bot-nameplate-preview-wrap/, 'redundant banner preview sample card removed')

  // 4. Sidebar partner banner cards retain classic sizing while Partners & Workspaces headers share a compact 12px/30px scale, zero unwanted section gap, and right-aligned collapse buttons.
  assert.match(styles, /\.kode-bot-item\{height:50px;min-height:50px;padding:6px 10px\}/)
  assert.match(styles, /\.kode-bot-row \.kode-bot-avatar\{width:24px;height:24px;font-size:11px\}/)
  assert.match(styles, /\.kode-bots-page \.kode-bots-section\{display:flex;flex-direction:column;gap:10px;min-width:0\}/)
  assert.match(styles, /\.kode-bots-section\{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px\}/)
  assert.match(styles, /\.kode-bots-list\{display:flex;flex-direction:column;gap:4px;padding:0 2px 6px 4px\}/)
  assert.match(styles, /\.kode-bots-header-button\{[^}]*width:28px;height:28px;/)
  assert.match(styles, /\.kode-bots-section-header\{[^}]*height:var\(--workspace-toolbar-height,30px\);/)
  assert.match(styles, /\.kode-bots-section-label\{position:relative;left:-1px;flex:none;white-space:nowrap;font-size:12px;font-weight:500;line-height:16px;/)
  assert.match(styles, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\)\{--workspace-toolbar-height:30px\}/)
  assert.match(styles, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]\{--workspace-toolbar-height:30px;height:30px;min-height:30px;cursor:pointer;user-select:none\}/)
  assert.match(styles, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]>\[class\*="sectionLabel"\]\{flex:0 1 auto;min-width:0;font-size:12px;font-weight:500;line-height:16px\}/)
  assert.match(styles, /\.kode-ws-collapse-slot\{flex:none;display:inline-flex;align-items:center;margin-left:2px;margin-right:auto;pointer-events:none\}/)
  assert.match(styles, /\.kode-ws-collapse-btn\{[^}]*width:28px;height:28px;[^}]*opacity:0;pointer-events:none;transition:opacity 120ms ease,background 120ms ease,color 120ms ease\}/)
  assert.match(styles, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]:is\(:hover,:focus-within\) \.kode-ws-collapse-btn,\.kode-ws-collapse-btn:focus-visible\{opacity:1;pointer-events:auto\}/)
  assert.match(styles, /\.kode-bots-collapse-btn,\.kode-worktrees-collapse-btn\{[^}]*width:0;min-width:0;margin-left:-4px;overflow:hidden;opacity:0;pointer-events:none;transition:width 120ms ease,margin-left 120ms ease,opacity 120ms ease,background 120ms ease,color 120ms ease\}/)
  assert.match(styles, /\.kode-bots-section-header:hover \.kode-bots-collapse-btn,\.kode-bots-section-header:focus-within \.kode-bots-collapse-btn,\.kode-bots-collapse-btn:focus-visible,\.kode-worktrees-section-header:hover \.kode-worktrees-collapse-btn,\.kode-worktrees-section-header:focus-within \.kode-worktrees-collapse-btn,\.kode-worktrees-collapse-btn:focus-visible\{width:28px;margin-left:0;opacity:1;pointer-events:auto\}/)
  assert.match(styles, /@media\(prefers-reduced-motion:reduce\)\{[^}]*\.kode-bots-collapse-btn,\.kode-worktrees-collapse-btn,[^}]*\.kode-ws-collapse-slot,\.kode-ws-collapse-btn,[^}]*transition:none\}/)
  assert.match(styles, /\.kode-ws-section-chevron,\.kode-bots-section-chevron,\.kode-worktrees-section-chevron\{[^}]*width:15px;height:15px;/)
  assert.match(styles, /\.kode-ws-collapse-btn\[aria-expanded=false\] \.kode-ws-section-chevron,\.kode-bots-collapse-btn\[aria-expanded=false\] \.kode-bots-section-chevron,\.kode-worktrees-collapse-btn\[aria-expanded=false\] \.kode-worktrees-section-chevron\{transform:rotate\(-90deg\)\}/)
  assert.match(styles, /\.kode-unified-workspaces\[data-workspaces-hidden="true"\]:not\(\[data-sidebar-rail\]\)>:has\(>\[data-sidebar-workspace-header\]\)\{flex:none;height:auto;min-height:0\}/)
  assert.match(styles, /\.kode-unified-workspaces\[data-workspaces-hidden="true"\]:not\(\[data-sidebar-rail\]\) \[data-sidebar-list-area\]\{display:none\}/)
  assert.doesNotMatch(styles, /\.kode-ws-hide-btn\b|\.kode-ws-hidden-bar\b|\.kode-ws-toggle-slot\b|\.kode-ws-section-toggle\b|\.kode-bots-section-toggle\b/)

  // 5. Systemic overflow containment for compiled/dev Menu_root & SelectField, BranchPicker, SettingsTag, watch-grid, and notch popover.
  assert.match(styles, /\.kode-field\{display:grid;grid-template-columns:minmax\(0,1fr\);min-width:0;max-width:100%;/)
  assert.match(styles, /\.kode-field>:is\(\[class\$="_root"\],\[class\*="Menu_root"\]\)\{display:block;min-width:0;max-width:100%;width:100%\}/)
  assert.match(styles, /\.kode-hero-controls \.kode-mode-control>:is\(\[class\$="_root"\],\[class\*="Menu_root"\]\)/)
  assert.match(styles, /\.kode-field-select\{[^}]*max-width:100%;overflow:hidden;/)
  assert.match(styles, /\.kode-bot-row-control\.is-wide\{flex:0 1 320px;min-width:0;max-width:100%\}/)
  assert.match(styles, /\.kode-branch-trigger\{[^}]*min-width:0;max-width:100%;/)
  assert.match(styles, /\.kode-settings-tag\{[^}]*min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;/)
  assert.match(styles, /\.kode-watch-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:10px\}/)
  assert.match(styles, /\.kode-model-control \.kode-trigger\{max-width:100%\}/)
  assert.match(styles, /\.kode-notch-cli-popover\{[^}]*max-width:calc\(100vw - 32px\)/)
})

test('built @kode/dsh-chat dispatches mermaid, mmd, svg, and kode-bot fences through conversation.chat.markdown.fence with MarkdownText fallback', () => {
  const chatSource = readFileSync(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
  const start = chatSource.indexOf('function localMarkdownFileLinks(')
  const end = chatSource.indexOf('const AssistantMarkdown = ')
  assert.ok(start > 0 && end > start, 'renderAssistantMarkdown block present in built chat client')
  const slotCalls = []
  const markdownTexts = []
  const scope = {
    react: { Fragment: 'fragment' },
    react_jsx_runtime: {
      Fragment: 'fragment',
      jsx: (type, props) => {
        if (type === 'MarkdownText') markdownTexts.push(props.text)
        return { type, props }
      },
    },
    _deepseek_ai_dsh_client_ui_primitives: { MarkdownText: 'MarkdownText' },
  }
  vm.runInNewContext(chatSource.slice(start, end) + '\nObject.assign(globalThis, { renderAssistantMarkdown })', scope)
  const renderSlot = (slot, props, options) => {
    slotCalls.push({ slot, props, options })
    return { slot, entryKey: options.entryKey, props }
  }

  // While streaming, falls back directly to MarkdownText without invoking fence slot.
  scope.renderAssistantMarkdown('```mermaid\ngraph TD\nA-->B\n```', { streaming: true }, renderSlot)
  assert.equal(slotCalls.length, 0)
  assert.equal(markdownTexts.length, 1)

  const doc = [
    'Before',
    '```mermaid title="Flow"',
    'graph TD',
    '  A-->B',
    '```',
    '```mmd',
    'sequenceDiagram',
    '  A->>B: hi',
    '```',
    '```svg',
    '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
    '```',
    '```python',
    'print(1)',
    '```',
    '```kode-bot',
    '{"name":"小奏"}',
    '```',
  ].join('\n')
  scope.renderAssistantMarkdown(doc, { streaming: false }, renderSlot)
  assert.deepEqual(slotCalls.map(call => call.options.entryKey), ['mermaid', 'mmd', 'svg', 'kode-bot'])
  assert.equal(slotCalls[0].slot, 'conversation.chat.markdown.fence')
  assert.equal(slotCalls[0].props.lang, 'mermaid')
  assert.equal(slotCalls[0].props.meta, 'title="Flow"')
  assert.equal(slotCalls[0].props.code, 'graph TD\n  A-->B\n')
  assert.equal(slotCalls[0].props.streaming, false)
  assert.equal(slotCalls[0].props.children, slotCalls[0].options.fallback)
  assert.equal(slotCalls[1].props.lang, 'mmd')
  assert.equal(slotCalls[1].props.code, 'sequenceDiagram\n  A->>B: hi\n')
  assert.equal(slotCalls[2].props.lang, 'svg')
  assert.match(slotCalls[2].props.code, /<svg viewBox="0 0 10 10">/)
  assert.equal(slotCalls[3].props.code, '{"name":"小奏"}')
})
