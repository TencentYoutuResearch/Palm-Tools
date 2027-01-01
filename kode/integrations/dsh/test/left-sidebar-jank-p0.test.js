import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  diskAgentClient,
  agentClientEntry,
  sceneSidebarCss,
  partnerCss,
  paStylesSource,
  botProfileSource,
  botStatusSource,
  sessionAppearanceSource,
] = await Promise.all([
  readAgentClientSource(),
  readText('../lib/agent-client.js').catch(() => null),
  readText('../src/agent-client.js'),
  readText('../src/agent-client/styles-scene-sidebar.css'),
  readText('../src/agent-client/styles-partner.css'),
  readText('../src/agent-client/pa-styles.js'),
  readText('../src/agent-client/bot-profile.js'),
  readText('../src/agent-client/bot-status.js'),
  readText('../src/agent-client/session-appearance.js'),
])

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function evalSlice(source, returnExpr, scope = {}) {
  const keys = Object.keys(scope)
  const values = keys.map(key => scope[key])
  return new Function(...keys, `${source}\nreturn (${returnExpr})`).apply(null, values)
}

function makeTrackedLinks(items) {
  let iterations = 0
  const proxy = new Proxy(items, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) {
        return function* () {
          iterations += 1
          yield* target
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { links: proxy, getIterations: () => iterations }
}

test('glass-backdrop: queryDynamicPanels uses single DYNAMIC_PANEL_UNION_SELECTOR query instead of 42 per-selector scans', () => {
  const glass = createGlassBackdrop()
  assert.equal(glass.DYNAMIC_PANEL_UNION_SELECTOR, glass.DYNAMIC_PANEL_SELECTORS.join(','))
  assert.ok(glass.DYNAMIC_PANEL_SELECTORS.length >= 40, 'tracks full dynamic panel list')

  const panelA = {
    id: 'panel-a',
    style: { props: new Map(), setProperty(k, v) { this.props.set(k, v) }, getPropertyValue(k) { return this.props.get(k) || '' } },
    getBoundingClientRect: () => ({ left: 800, top: 64, width: 280, height: 400 }),
  }
  const panelB = {
    id: 'panel-b',
    style: { props: new Map(), setProperty(k, v) { this.props.set(k, v) }, getPropertyValue(k) { return this.props.get(k) || '' } },
    getBoundingClientRect: () => ({ left: 320, top: 120, width: 340, height: 220 }),
  }
  const calls = []
  const doc = {
    body: {
      style: { props: new Map(), setProperty(k, v) { this.props.set(k, v) }, getPropertyValue(k) { return this.props.get(k) || '' } },
    },
    querySelectorAll(sel) {
      calls.push(sel)
      return sel === glass.DYNAMIC_PANEL_UNION_SELECTOR ? [panelA, panelB] : []
    },
  }

  const found = glass.queryDynamicPanels(doc)
  assert.deepEqual(found, [panelA, panelB])
  assert.equal(calls.length, 1, 'queryDynamicPanels must issue exactly 1 querySelectorAll call')
  assert.equal(calls[0], glass.DYNAMIC_PANEL_UNION_SELECTOR, 'queryDynamicPanels must query DYNAMIC_PANEL_UNION_SELECTOR')

  calls.length = 0
  const sceneRoot = {
    ownerDocument: doc,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
  }
  const updated = glass.syncDynamicPanelOffsets(sceneRoot, null, new WeakMap())
  assert.equal(updated, 2)
  assert.equal(calls.length, 1, 'syncDynamicPanelOffsets must issue exactly 1 querySelectorAll call')
  assert.equal(panelA.style.getPropertyValue('--kode-gp-x'), '-800px')
  assert.equal(panelB.style.getPropertyValue('--kode-gp-y'), '-120px')

  // Defensive fallback: if union selector throws on a host engine, falls back to per-selector iteration cleanly.
  const fallbackCalls = []
  const fallbackDoc = {
    querySelectorAll(sel) {
      fallbackCalls.push(sel)
      if (sel.includes(',')) throw new SyntaxError('unsupported selector list')
      return sel === 'aside[data-session-panel]' ? [panelA] : []
    },
  }
  const recovered = glass.queryDynamicPanels(fallbackDoc)
  assert.deepEqual(recovered, [panelA])
  assert.equal(fallbackCalls[0], glass.DYNAMIC_PANEL_UNION_SELECTOR)
  assert.equal(fallbackCalls.length, 1 + glass.DYNAMIC_PANEL_SELECTORS.length)
})

test('bot-profile: botLinkedSessionIds and botChildSessions reuse WeakMap byParent indices with exact result consistency, and botsActivitySummary caches results', () => {
  const treeHelperCode = between(sessionAppearanceSource, '  const sessionTreeChildrenCache =', '  const dirSessionsByIdCache =')
  const linkedCode = between(botProfileSource, '  function botLinkedSessionIds(', '  const botsByIdCache =')
  const summaryCode = between(botProfileSource, '  function botsActivitySummary(', '  function BotPinIcon(')
  const childCode = between(botProfileSource, '  function botChildSessions(', '  function BotsNest(')

  let currentLocaleSnap = { active: 'zh-CN', revision: 1 }
  let activityStateCalls = 0
  const api = evalSlice(
    [
      botStatusSource,
      treeHelperCode,
      linkedCode,
      'const _rawBotActivityState = botActivityState;',
      'botActivityState = (...args) => { _onActivityCall(); return _rawBotActivityState(...args); };',
      summaryCode,
      childCode,
    ].join('\n'),
    '{ botLinkedSessionIds, botChildSessions, botsActivitySummary, getSessionTreeChildrenByParent }',
    {
      Map,
      Set,
      WeakMap,
      Array,
      Object,
      String,
      _onActivityCall: () => { activityStateCalls += 1 },
      kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (_m, n) => (n in params ? String(params[n]) : _m)) : key,
      kodeLocaleRuntime: { getSnapshot: () => currentLocaleSnap },
      avatarContext: {
        get: name => (name === 'locale' ? { getSnapshot: () => currentLocaleSnap } : undefined),
      },
    },
  )

  // Construct 18 bots and 600 links (including transitive chains, cycles, archived links, self-links, and owned fallback titles).
  const bots = Array.from({ length: 18 }, (_, i) => ({
    id: `bot-${i}`,
    name: `Partner ${i}`,
    main_session_id: `main-${i}`,
    sessions: i === 0 ? [{ id: 'main-0', title: 'Main 0' }, { id: 'owned-0', title: 'Owned Child' }] : [],
  }))
  const rawLinks = []
  for (let i = 0; i < 18; i++) {
    rawLinks.push({ parent: `main-${i}`, child: `child-${i}-a`, title: `Task ${i}A` })
    rawLinks.push({ parent: `child-${i}-a`, child: `grand-${i}-a`, title: `Grand ${i}A` })
    rawLinks.push({ parent: `grand-${i}-a`, child: `main-${i}`, title: 'Cycle Back' }) // cycle must terminate cleanly
    rawLinks.push({ parent: `main-${i}`, child: `archived-${i}`, title: 'Archived', archived: true })
    rawLinks.push({ parent: `main-${i}`, child: `main-${i}`, title: 'Self' })
  }
  // Owned session title fallback when link has empty title
  rawLinks.push({ parent: 'main-0', child: 'owned-0', title: '' })
  // Pad to 600+ links like real workspaces
  for (let j = 0; j < 520; j++) {
    rawLinks.push({ parent: `other-parent-${j % 40}`, child: `other-child-${j}`, title: `Noise ${j}` })
  }

  // 1. botLinkedSessionIds builds byParent ONCE across all 18 bots and matches brute-force BFS.
  const trackedLinked = makeTrackedLinks(rawLinks)
  for (const bot of bots) {
    const ids = api.botLinkedSessionIds(bot, {}, trackedLinked.links)
    const expected = bot.id === 'bot-0'
      ? ['main-0', 'owned-0', 'child-0-a', 'grand-0-a']
      : [`main-${bot.id.slice(4)}`, `child-${bot.id.slice(4)}-a`, `grand-${bot.id.slice(4)}-a`]
    assert.deepEqual(ids.sort(), expected.sort(), `botLinkedSessionIds exact match for ${bot.id}`)
  }
  assert.equal(trackedLinked.getIterations(), 1, 'botLinkedSessionIds must scan links array exactly once across 18 bots via WeakMap index')

  // 2. botChildSessions builds byParent ONCE across all 18 bots and preserves exact child rows & titles.
  const trackedChildren = makeTrackedLinks(rawLinks)
  for (const bot of bots) {
    const rows = api.botChildSessions(bot, trackedChildren.links)
    const byId = new Map(rows.map(r => [r.id, r.title]))
    if (bot.id === 'bot-0') {
      assert.deepEqual([...byId.keys()].sort(), ['child-0-a', 'grand-0-a', 'owned-0'])
      assert.equal(byId.get('owned-0'), 'Owned Child', 'preserves owned session title when link title is empty')
      assert.equal(byId.get('child-0-a'), 'Task 0A')
      assert.equal(byId.get('grand-0-a'), 'Grand 0A')
    } else {
      const idx = bot.id.slice(4)
      assert.deepEqual([...byId.keys()].sort(), [`child-${idx}-a`, `grand-${idx}-a`])
      assert.equal(byId.get(`child-${idx}-a`), `Task ${idx}A`)
      assert.equal(byId.get(`grand-${idx}-a`), `Grand ${idx}A`)
    }
    assert.equal(byId.has(bot.main_session_id), false, 'never includes main session in botChildSessions')
  }
  assert.equal(trackedChildren.getIterations(), 1, 'botChildSessions must scan links array exactly once across 18 bots via WeakMap index')

  // 3. Passing a new links array invalidates WeakMap and immediately reflects new links.
  const updatedLinks = [...rawLinks, { parent: 'main-1', child: 'child-1-new', title: 'Fresh Child' }]
  assert.ok(api.botLinkedSessionIds(bots[1], {}, updatedLinks).includes('child-1-new'))
  assert.ok(api.botChildSessions(bots[1], updatedLinks).some(row => row.id === 'child-1-new' && row.title === 'Fresh Child'))

  // 4. botsActivitySummary caches by (bots, statuses, catalogById, watches, links, lang) without cross-host thrashing.
  const statuses = new Map([
    ['main-0', { running: true }],
    ['grand-1-a', { running: true }],
  ])
  const catalogById = {}
  const watches = { runs: [] }
  const remoteBots = [{ id: 'remote-1', main_session_id: 'r-main', sessions: [] }]
  const emptyRemoteLinks = Object.freeze([])

  activityStateCalls = 0
  const s1 = api.botsActivitySummary(bots, statuses, catalogById, watches, rawLinks)
  assert.deepEqual(s1, { state: 'ongoing', ongoing: 1, delegating: 1, label: '1 位伙伴进行中 · 1 位伙伴委派中' })
  assert.equal(activityStateCalls, 18)

  // Repeat call with identical inputs -> 0 extra botActivityState calls and identical cached object
  const s2 = api.botsActivitySummary(bots, statuses, catalogById, watches, rawLinks)
  assert.equal(s2, s1, 'repeat botsActivitySummary returns cached object')
  assert.equal(activityStateCalls, 18, 'cached botsActivitySummary does not recompute botActivityState')

  // Interleaved remote host call does NOT evict local host WeakMap entry
  const r1 = api.botsActivitySummary(remoteBots, statuses, catalogById, watches, emptyRemoteLinks)
  assert.equal(r1.state, undefined)
  assert.equal(activityStateCalls, 19)
  const s3 = api.botsActivitySummary(bots, statuses, catalogById, watches, rawLinks)
  assert.equal(s3, s1, 'interleaved remote roster call does not evict local roster summary cache')
  assert.equal(activityStateCalls, 19)

  // Mutating statuses ref invalidates cache cleanly
  const nextStatuses = new Map([['grand-1-a', { running: true }]])
  const s4 = api.botsActivitySummary(bots, nextStatuses, catalogById, watches, rawLinks)
  assert.deepEqual(s4, { state: 'delegating', ongoing: 0, delegating: 1, label: '1 位伙伴委派中' })
  assert.equal(activityStateCalls, 37)

  // Locale active switch invalidates cache cleanly (real LocaleSnapshot uses { active, revision })
  currentLocaleSnap = { active: 'en-US', revision: 2 }
  const s5 = api.botsActivitySummary(bots, nextStatuses, catalogById, watches, rawLinks)
  assert.notEqual(s5, s4)
  assert.equal(activityStateCalls, 55)

  // Dictionary revision bump under the same active locale also invalidates cache cleanly
  currentLocaleSnap = { active: 'en-US', revision: 3 }
  const s6 = api.botsActivitySummary(bots, nextStatuses, catalogById, watches, rawLinks)
  assert.notEqual(s6, s5)
  assert.equal(activityStateCalls, 73)

  // Non-array links input to botChildSessions is safely ignored (no WeakMap throw)
  assert.deepEqual(api.botChildSessions(bots[1], null), [])
  assert.deepEqual(api.botChildSessions(bots[1], { invalid: true }), [])
})

test('CSS contracts: freeze-width sidebar root, left-sidebar-only frame transition disable (preserving rightbar/centered), and zero topbar layout transitions', () => {
  if (diskAgentClient !== null) {
    assert.equal(diskAgentClient, builtAgentClient, 'lib/agent-client.js must match build:client output')
  }

  // 1. Frame disables grid-template-columns transition ONLY when [data-kode-sidebar-toggling] is active, preserving rightbar / centeredSidebar transitions
  assert.match(
    sceneSidebarCss,
    /html:not\(\[data-windows-titlebar\]\)\s*\[data-slot="root"\]\s*>\s*\[class\$="_frame"\]\[data-animating\]\[data-kode-sidebar-toggling\]:not\(\[data-sidebar-drawer\]\)\s*\{\s*transition:none;\s*\}/,
    'floating sidebar frame disables grid-template-columns transition only during left sidebar toggle',
  )
  assert.doesNotMatch(
    sceneSidebarCss,
    /\[class\$="_frame"\]\[data-animating\]:not\(\[data-sidebar-drawer\]\)\s*\{\s*transition:none;\s*\}/,
    'must not blanket-disable [data-animating] on _frame (would break rightbar and centeredSidebar transitions)',
  )

  // 2. Outer [data-slot=sidebar] clips cleanly and inner [class*="root"] locks width to expanded width (no width:100%!important reflow trap)
  assert.match(
    sceneSidebarCss,
    /\[class\$="_sidebarCol"\]\s*>\s*\[data-slot=sidebar\]\s*\{[^}]*display:block!important;[^}]*overflow:hidden;/,
    'outer [data-slot=sidebar] provides rounded overflow:hidden clip without clipping _sidebarCol::before shadow',
  )
  const sidebarRootRule = sceneSidebarCss.match(
    /html:not\(\[data-windows-titlebar\]\)\s*\[data-slot="root"\]\s*>\s*\[class\$="_frame"\]:not\(\[data-sidebar-drawer\]\)\s*>\s*\[class\$="_sidebarCol"\]\s*\[data-slot=sidebar\]\s*>\s*\[class\*="root"\]\s*\{[^}]*\}/,
  )
  assert.ok(sidebarRootRule, 'sidebar root rule exists in styles-scene-sidebar.css')
  assert.doesNotMatch(sidebarRootRule[0], /width:100%!important/, 'sidebar root must not force width:100%!important during collapse/expand')
  assert.match(sidebarRootRule[0], /width:var\(--kode-float-sidebar-expanded-width,236px\)!important/, 'sidebar root freezes inner width to --kode-float-sidebar-expanded-width')
  assert.match(
    sceneSidebarCss,
    /\[data-slot=sidebar\]\s*>\s*\[class\*="root"\]\[data-sidebar-animating\]\s*\{\s*transition:none;\s*\}/,
    'sidebar root disables upstream width transition while [data-sidebar-animating]',
  )

  // 3. Partner, PA, ordinary, and shared topbars have NO left or margin-inline-start layout transition
  assert.doesNotMatch(partnerCss, /header\[data-window-drag\]:has\(\[data-kode-partner-topbar\]\)\s*\{[^}]*transition:\s*left\b/, 'partner topbar must not animate left')
  assert.doesNotMatch(sceneSidebarCss, /header\[data-window-drag\]\s*\{[^}]*transition:\s*margin-inline-start\b/, 'ordinary header must not animate margin-inline-start')
  assert.doesNotMatch(sceneSidebarCss, /\.kode-shared-conversation\s*>\s*header\s*\{[^}]*transition:\s*margin-inline-start\b/, 'shared conversation header must not animate margin-inline-start')
  assert.doesNotMatch(paStylesSource, /\.kode-pa-page\s*>\s*:is\(\.kode-pa-glass-header,\s*\.kode-pg-bar\)\s*\{[^}]*transition:\s*left\b/, 'PA header must not animate left')
})

const skipChrome = process.env.KODE_SKIP_CHROME_TESTS === '1' || !resolveChrome()

test('Headless Chrome: left sidebar toggle disables frame grid transition while rightbar/centered toggles preserve it, freezes inner root width, and settles partner topbar in 1 ResizeObserver pass', { skip: skipChrome, timeout: 60000 }, async () => {
  const syncFnSource = between(agentClientEntry, '  function parseFloatingSidebarExpandedWidth(', "  return { inject: ['slots'")
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-left-sidebar-jank-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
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
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const html = `<!doctype html><html data-kode-platform="macos" data-kode-embed=""><head><meta charset="utf-8"><style>
      :root { --ds-transition-duration-slow: 300ms; --ds-ease-in-out: cubic-bezier(.4,0,.2,1); --dsw-alias-bg-base: #ffffff; }
      * { box-sizing: border-box; }
      html, body, #root, [data-slot="root"] { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; }
      /* Mirror upstream AppFrame.module.css and SidebarRoot.module.css rules */
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 280px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); width: 100%; height: 100%; overflow: hidden; }
      .AppFrame_frame[data-animating] { transition: grid-template-columns var(--ds-transition-duration-slow) var(--ds-ease-in-out); }
      .AppFrame_sidebarCol { grid-column: 1; grid-row: 1; min-width: 0; overflow: hidden; }
      .AppFrame_centerCol { grid-column: 2; grid-row: 1; min-width: 0; position: relative; display: flex; flex-direction: column; overflow: hidden; }
      .SidebarRoot_root { display: flex; flex-direction: column; height: 100%; }
      .SidebarRoot_root[data-sidebar-animating] { transition: width var(--ds-transition-duration-slow) var(--ds-ease-in-out); }
      .SidebarRoot_fading > * { opacity: 0; transition: opacity 150ms var(--ds-ease-in-out); }
      [data-phase] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
      ${sceneSidebarCss}
      ${partnerCss}
    </style></head><body><div id="root"><div data-slot="root">
      <div id="frame" class="AppFrame_frame">
        <div id="sidebar-col" class="AppFrame_sidebarCol">
          <div id="sidebar-slot" data-slot="sidebar" style="display:contents">
            <div id="sb-root" class="SidebarRoot_root" style="width:280px">
              <div id="sb-body" style="width:100%;height:100px">Sidebar Tree</div>
            </div>
          </div>
        </div>
        <div id="center-col" class="AppFrame_centerCol">
          <div data-phase="active" data-kode-topbar="partner">
            <div data-slot="conversation.header" style="display:contents">
              <header id="partner-header" data-window-drag="">
                <div id="pg-bar" class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
                  <div class="kode-pg-island kode-pg-left">小奏</div>
                  <div class="kode-pg-drag-spacer"></div>
                  <div class="kode-pg-right-wrap"><div class="kode-pg-island kode-pg-tools">⋯</div></div>
                </div>
              </header>
            </div>
          </div>
        </div>
      </div>
    </div></div><script>
      ${syncFnSource}
      installFloatingSidebarWidthSync({ effect(fn) { return fn() } });
      const frame = document.getElementById('frame');
      const sidebarCol = document.getElementById('sidebar-col');
      const sidebarSlot = document.getElementById('sidebar-slot');
      const sbRoot = document.getElementById('sb-root');
      const header = document.getElementById('partner-header');
      const pgBar = document.getElementById('pg-bar');
      let resizeCount = 0;
      const widths = [];
      const ro = new ResizeObserver(entries => {
        for (const e of entries) {
          resizeCount += 1;
          widths.push(Math.round(e.contentRect.width));
        }
      });
      ro.observe(pgBar);
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve());
      window.runCheck = async () => {
        await raf();
        await raf();
        const expandedHeaderLeft = Math.round(header.getBoundingClientRect().left);
        const expandedRootWidth = Math.round(sbRoot.getBoundingClientRect().width);
        const slotOverflow = getComputedStyle(sidebarSlot).overflow;
        const colOverflow = getComputedStyle(sidebarCol).overflow;

        // Control 1: Right Tool Sidebar toggle (data-rightbar-collapsed + data-animating WITHOUT left sidebar collapse change) MUST preserve grid-template-columns transition!
        frame.setAttribute('data-rightbar-collapsed', '');
        await flushMicrotasks();
        frame.removeAttribute('data-rightbar-collapsed');
        frame.setAttribute('data-animating', '');
        await flushMicrotasks();
        const rightbarHasTogglingAttr = frame.hasAttribute('data-kode-sidebar-toggling');
        const rightbarFrameTransitionProp = getComputedStyle(frame).transitionProperty;
        const rightbarFrameTransitionDur = getComputedStyle(frame).transitionDuration;
        frame.removeAttribute('data-animating');
        await flushMicrotasks();

        // Control 2: centeredSidebar toggle (data-animating WITHOUT left sidebar collapse change) MUST also preserve grid-template-columns transition!
        frame.setAttribute('data-animating', '');
        await flushMicrotasks();
        const centeredHasTogglingAttr = frame.hasAttribute('data-kode-sidebar-toggling');
        const centeredFrameTransitionDur = getComputedStyle(frame).transitionDuration;
        frame.removeAttribute('data-animating');
        await flushMicrotasks();

        // Start left sidebar collapse: frame gets data-sidebar-collapsed + data-animating, root enters .fading + data-sidebar-animating
        resizeCount = 0;
        widths.length = 0;
        frame.setAttribute('data-sidebar-collapsed', '');
        frame.setAttribute('data-animating', '');
        frame.style.gridTemplateColumns = '0px minmax(0, 1fr)';
        sbRoot.className = 'SidebarRoot_root SidebarRoot_fading';
        sbRoot.setAttribute('data-sidebar-animating', 'true');
        await flushMicrotasks();
        void frame.offsetWidth;

        const collapseHasTogglingAttr = frame.hasAttribute('data-kode-sidebar-toggling');
        const frameTransition = getComputedStyle(frame).transitionDuration;
        const rootTransition = getComputedStyle(sbRoot).transitionDuration;
        const headerTransition = getComputedStyle(header).transitionDuration;

        // Sample mid-collapse (~90ms into 220ms sidebarCol width transition)
        await wait(90);
        const midCollapseColWidth = Math.round(sidebarCol.getBoundingClientRect().width);
        const midCollapseRootWidth = Math.round(sbRoot.getBoundingClientRect().width);
        const midCollapseHeaderLeft = Math.round(header.getBoundingClientRect().left);

        // Wait for collapse settle
        await wait(180);
        sbRoot.className = 'SidebarRoot_root SidebarRoot_collapsed';
        sbRoot.removeAttribute('style');
        sbRoot.removeAttribute('data-sidebar-animating');
        frame.removeAttribute('data-animating');
        await flushMicrotasks();
        await raf();
        const settledHasTogglingAttr = frame.hasAttribute('data-kode-sidebar-toggling');
        const collapsedHeaderLeft = Math.round(header.getBoundingClientRect().left);
        const collapsedRootWidth = Math.round(sbRoot.getBoundingClientRect().width);
        const collapseResizeCount = resizeCount;

        // Start expand: root immediately drops .collapsed and sets data-sidebar-animating
        resizeCount = 0;
        frame.removeAttribute('data-sidebar-collapsed');
        frame.setAttribute('data-animating', '');
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr)';
        sbRoot.className = 'SidebarRoot_root';
        sbRoot.setAttribute('data-sidebar-animating', 'true');
        sbRoot.style.width = '280px';
        await flushMicrotasks();
        void frame.offsetWidth;

        const expandHasTogglingAttr = frame.hasAttribute('data-kode-sidebar-toggling');
        const expandFrameTransition = getComputedStyle(frame).transitionDuration;
        const midExpandRootWidth = Math.round(sbRoot.getBoundingClientRect().width);
        const midExpandHeaderLeft = Math.round(header.getBoundingClientRect().left);
        // Mid-flight rightbar toggle while left sidebar settle window is still open immediately restores rightbar transition
        frame.setAttribute('data-rightbar-collapsed', '');
        await flushMicrotasks();
        const midFlightRightbarClearedToggling = !frame.hasAttribute('data-kode-sidebar-toggling');
        const midFlightRightbarTransitionDur = getComputedStyle(frame).transitionDuration;
        frame.removeAttribute('data-animating');
        await wait(260);
        const expandResizeCount = resizeCount;

        return {
          expandedHeaderLeft,
          expandedRootWidth,
          slotOverflow,
          colOverflow,
          rightbarHasTogglingAttr,
          rightbarFrameTransitionProp,
          rightbarFrameTransitionDur,
          centeredHasTogglingAttr,
          centeredFrameTransitionDur,
          collapseHasTogglingAttr,
          frameTransition,
          rootTransition,
          headerTransition,
          midCollapseColWidth,
          midCollapseRootWidth,
          midCollapseHeaderLeft,
          settledHasTogglingAttr,
          collapsedHeaderLeft,
          collapsedRootWidth,
          collapseResizeCount,
          expandHasTogglingAttr,
          expandFrameTransition,
          midExpandRootWidth,
          midExpandHeaderLeft,
          midFlightRightbarClearedToggling,
          midFlightRightbarTransitionDur,
          expandResizeCount,
        };
      };
    </script></body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const res = await evaluate('window.runCheck()')
    assert.equal(res.expandedRootWidth, 236, 'expanded inner sidebar root matches floating 236px width')
    assert.equal(res.expandedHeaderLeft, 256, 'expanded partner header starts at 256px clearing sidebar +/◧')
    assert.equal(res.slotOverflow, 'hidden', 'outer [data-slot=sidebar] clips frozen inner root')
    assert.equal(res.colOverflow, 'visible', '_sidebarCol keeps overflow:visible so ::before shadow is unclipped')
    // Right Tool Sidebar and centeredSidebar controls preserve upstream grid-template-columns transition
    assert.equal(res.rightbarHasTogglingAttr, false, 'rightbar toggle must not set data-kode-sidebar-toggling')
    assert.equal(res.rightbarFrameTransitionProp, 'grid-template-columns', 'rightbar toggle preserves grid-template-columns transition property')
    assert.equal(res.rightbarFrameTransitionDur, '0.3s', 'rightbar toggle preserves 300ms grid-template-columns transition duration')
    assert.equal(res.centeredHasTogglingAttr, false, 'centeredSidebar toggle must not set data-kode-sidebar-toggling')
    assert.equal(res.centeredFrameTransitionDur, '0.3s', 'centeredSidebar toggle preserves 300ms grid-template-columns transition duration')
    // Left sidebar collapse/expand disables frame grid transition via data-kode-sidebar-toggling and clears it cleanly
    assert.equal(res.collapseHasTogglingAttr, true, 'left sidebar collapse sets data-kode-sidebar-toggling')
    assert.equal(res.frameTransition, '0s', '_frame[data-animating][data-kode-sidebar-toggling] disables grid-template-columns transition')
    assert.equal(res.rootTransition, '0s', 'sidebar root disables upstream width transition while animating')
    assert.equal(res.headerTransition, '0s', 'partner header disables left layout transition')
    assert.ok(res.midCollapseColWidth < 236, `outer _sidebarCol actually animates narrower mid-collapse (got ${res.midCollapseColWidth}px)`)
    assert.equal(res.midCollapseRootWidth, 236, 'inner sidebar root stays frozen at 236px during collapse fade instead of per-frame reflow')
    assert.equal(res.midCollapseHeaderLeft, 92, 'partner header snaps immediately to collapsed drag start 92px')
    assert.equal(res.settledHasTogglingAttr, false, 'data-kode-sidebar-toggling clears when data-animating ends')
    assert.equal(res.collapsedHeaderLeft, 92, 'settled collapsed partner header aligns at 92px clearing macOS traffic lights')
    assert.equal(res.collapsedRootWidth, 52, 'settled collapsed sidebar root matches 52px rail width')
    assert.ok(res.collapseResizeCount <= 2, `partner topbar ResizeObserver fires at most once per collapse toggle, not per-frame (got ${res.collapseResizeCount})`)
    assert.equal(res.expandHasTogglingAttr, true, 'left sidebar expand sets data-kode-sidebar-toggling')
    assert.equal(res.expandFrameTransition, '0s', 'left sidebar expand disables frame grid-template-columns transition')
    assert.equal(res.midExpandRootWidth, 236, 'inner sidebar root lays out once at 236px immediately on expand')
    assert.equal(res.midExpandHeaderLeft, 256, 'partner header snaps immediately to expanded drag start 256px')
    assert.equal(res.midFlightRightbarClearedToggling, true, 'rightbar toggle during left-sidebar settle clears data-kode-sidebar-toggling immediately')
    assert.equal(res.midFlightRightbarTransitionDur, '0.3s', 'rightbar toggle during left-sidebar settle immediately restores 300ms grid transition')
    assert.ok(res.expandResizeCount <= 2, `partner topbar ResizeObserver fires at most once per expand toggle, not per-frame (got ${res.expandResizeCount})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
