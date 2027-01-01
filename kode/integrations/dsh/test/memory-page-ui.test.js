import { readSection } from '../scripts/client-section.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const stylesSrc = readSection('styles.js')
const graphStylesSrc = readFileSync(new URL('../src/agent-client/memory-graph-styles.js', import.meta.url), 'utf8')
const memoryPageSrc = readFileSync(new URL('../src/agent-client/memory-page.js', import.meta.url), 'utf8')
const memoryGitSrc = readFileSync(new URL('../src/agent-client/memory-git.js', import.meta.url), 'utf8')
// The bundle includes the audit module ahead of the page; the page's ID chip uses its shortening helper.
const memoryAuditSrc = readFileSync(new URL('../src/agent-client/memory-audit.js', import.meta.url), 'utf8')
const memoryGraphSrc = readFileSync(new URL('../src/agent-client/memory-graph.js', import.meta.url), 'utf8')
const memoryGraphModelSrc = readFileSync(new URL('../src/agent-client/memory-graph-model.js', import.meta.url), 'utf8')
const botProfileSrc = readFileSync(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
  } else if (node && typeof node === 'object') {
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) findAll(node.children, pred, out)
  }
  return out
}

function visibleText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join('')
  if (typeof node === 'object') return visibleText(node.children)
  return ''
}

function expand(node) {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
  return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : node.children }
}

function createMemoryHarness({ summary, hosts = [{ id: 'local', name: '此计算机' }], stateOverrides = {}, openSession, fetchResponse, kodeLocaleRuntime, runEffects = false, trackEffectDeps = false, clipboardWriteText } = {}) {
  const states = new Map()
  let stateCursor = 0
  let refCursor = 0
  let effectCursor = 0
  const refs = []
  const effectSlots = []
  const apiCalls = []
  const docListeners = new Map()
  const pendingEffects = []
  const cleanups = []
  const timers = new Map()
  const clearedTimers = []
  const botProfileSlice = botProfileSrc.slice(
    botProfileSrc.indexOf('  function botProfile'),
    botProfileSrc.indexOf('  function useBotAvatarStatus'),
  )
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const kodeT = (key, params) => {
    if (!params) return key
    return key.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
  }
  const scope = {
    React: { Fragment: 'fragment' },
    h,
    kodeT,
    kodeLocaleRuntime,
    Button: 'Button',
    SelectField: 'SelectField',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    ServiceRecoveryLink: 'ServiceRecoveryLink',
    AgentAvatar: 'AgentAvatar',
    IconRefreshOutlineRegular: 'IconRefresh',
    IconCheckOutlineRegular: 'IconCheck',
    IconChevronDownOutlineRegular: 'IconChevronDown',
    IconSearchOutlineRegular: 'IconSearch',
    IconSparkleRegular: 'IconSparkle',
    sidebarIconSize: 16,
    navIcon: (size, ...paths) => h('svg', { width: size, height: size }, ...paths),
    transport: { current: 'local' },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { clipboard: { writeText: clipboardWriteText ?? (async () => {}) } },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      hidden: false,
      activeElement: null,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    },
    URLSearchParams,
    setTimeout: (() => {
      let nextId = 1
      return fn => {
        const id = nextId++
        timers.set(id, fn)
        return id
      }
    })(),
    clearTimeout: id => { clearedTimers.push(id); timers.delete(id) },
    setInterval: () => 0,
    clearInterval() {},
    fetchHost: async (url, init, host) => {
      apiCalls.push({ url, init, host })
      const payload = typeof fetchResponse === 'function' ? await fetchResponse(url, init, host) : {}
      return { ok: true, status: 200, json: async () => payload }
    },
    parseHostJson: async res => res.json(),
    useProjectHosts: () => ({ data: { hosts }, loaded: true }),
    useSyncExternalStore: (sub, get) => {
      if (typeof sub === 'function') {
        const unsub = sub(() => {})
        if (typeof unsub === 'function') unsub()
      }
      return get()
    },
    useEffect(fn, deps) {
      if (!runEffects) return
      if (!trackEffectDeps) {
        pendingEffects.push({ idx: -1, fn, deps })
        return
      }
      const idx = effectCursor++
      const prev = effectSlots[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) pendingEffects.push({ idx, fn, deps })
    },
    useMemo: fn => fn(),
    useRef: initial => {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useState: initial => {
      const idx = stateCursor++
      if (!states.has(idx)) {
        const initVal = idx in stateOverrides
          ? stateOverrides[idx]
          : (typeof initial === 'function' ? initial() : initial)
        states.set(idx, initVal)
      }
      return [
        states.get(idx),
        next => states.set(idx, typeof next === 'function' ? next(states.get(idx)) : next),
      ]
    },
    memorySphereCamera: () => ({ rotation: [0, 0, 0, 1], zoom: 1, dx: 0, dy: 0 }),
    mountMemorySphere: () => ({ configure() {}, aim() {}, zoom() {}, reset() {}, destroy() {} }),
  }
  vm.runInNewContext(
    `${botProfileSlice}\n${memoryGraphModelSrc}\n${memoryGraphSrc}\n${memoryGitSrc}\n${memoryAuditSrc}\n${memoryPageSrc}\nthis.exports = { KodeMemoryPage, MemoryGraph, MemoryGit, MemoryGitCapsule, MemoryGitAlertBanner, MemorySources, MemoryRefChip, MemoryBody, MemorySupersedesDiff, MemoryPendingMoreMenu, MemoryRefPreview, MemoryCodeBlock, MemoryIdChip, MemorySubject, memorySubjectLabel, canonicalEnergyKey, normalizeEnergyAuthors, shouldShowAuthorChip, parseMemorySections, memoryInline, publishMemory };`,
    scope,
  )
  if (summary) scope.exports.publishMemory({ data: summary, error: '', recoveryNeeded: false, loaded: true })
  const flushEffects = () => {
    if (!runEffects) return
    for (const item of pendingEffects.splice(0)) {
      if (trackEffectDeps && item.idx >= 0) {
        try { effectSlots[item.idx]?.cleanup?.() } catch {}
        const cleanup = item.fn()
        effectSlots[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      } else {
        const cleanup = item.fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
    }
  }
  return {
    apiCalls,
    states,
    refs,
    timers,
    clearedTimers,
    document: scope.document,
    ...scope.exports,
    dispatchDocEvent(type, event) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
    },
    unmount() {
      while (cleanups.length) { try { cleanups.pop()() } catch {} }
      for (let i = 0; i < effectSlots.length; i++) {
        try { effectSlots[i]?.cleanup?.() } catch {}
        effectSlots[i] = undefined
      }
    },
    renderComponent(Component, props) {
      if (!trackEffectDeps) {
        while (cleanups.length) { try { cleanups.pop()() } catch {} }
      }
      pendingEffects.length = 0
      stateCursor = 0
      refCursor = 0
      effectCursor = 0
      const tree = expand(Component(props))
      flushEffects()
      return tree
    },
    render() {
      if (!trackEffectDeps) {
        while (cleanups.length) { try { cleanups.pop()() } catch {} }
      }
      pendingEffects.length = 0
      stateCursor = 0
      refCursor = 0
      effectCursor = 0
      const tree = expand(scope.exports.KodeMemoryPage({ slots: {}, openSession }))
      flushEffects()
      return tree
    },
  }
}

test('memory page uses unified 1140px width across tabs, stable scrollbar gutter, and responsive collapse', () => {
  assert.match(stylesSrc, /\.kode-settings-main \.kode-settings-page\{max-width:960px;margin:0 auto;padding-bottom:0\}/)
  assert.match(stylesSrc, /\.kode-settings-main\{[^}]*overflow:auto;scrollbar-gutter:stable;/)
  assert.match(graphStylesSrc, /\.kode-settings-main \.kode-settings-page\.kode-memory-page\{max-width:1140px\}/)
  assert.doesNotMatch(graphStylesSrc, /:has\(#kode-memory-facts\)/)
  // No competing max-width rule on .kode-memory-page in styles.js
  assert.doesNotMatch(stylesSrc, /\.kode-memory-page\{[^}]*max-width:/)
  // Sibling settings pages retain their dedicated widths (Worktrees 960px default, Bot settings 940px)
  assert.match(stylesSrc, /\.kode-bot-settings-view \.kode-settings-page\.kode-bot-settings\{max-width:940px;/)
  // Two-column card grid collapses to 1 column at <=720px container and viewport
  assert.match(stylesSrc, /\.kode-memory-page \.kode-memory-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:12px/)
  assert.match(stylesSrc, /@container \(max-width:720px\)\{\.kode-memory-page \.kode-memory-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/)
  assert.match(stylesSrc, /@media \(max-width:720px\)\{\.kode-memory-page \.kode-memory-grid,\.kode-memory-diff-pair\{grid-template-columns:minmax\(0,1fr\)\}/)
  // Diff pair collapses on narrow card container
  assert.match(stylesSrc, /\.kode-memory-diff-pair\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/)
  assert.match(stylesSrc, /@container \(max-width:380px\)\{\.kode-memory-diff-pair\{grid-template-columns:minmax\(0,1fr\)\}\}/)
  // Kind indicator accents & dark theme tokens
  for (const kind of ['invariant', 'recipe', 'dead_end', 'preference', 'gotcha']) {
    assert.match(stylesSrc, new RegExp(`\\.kode-memory-card\\[data-kind=${kind}\\]::before`))
    assert.match(stylesSrc, new RegExp(`\\.kode-memory-kind-pill\\[data-kind=${kind}\\]`))
  }
  assert.match(stylesSrc, /body\[data-ds-dark-theme\] \.kode-memory-page\{/)
  assert.match(graphStylesSrc, /body\[data-ds-dark-theme\] \.kode-memory-orbit\{/)
  // Sticky floating batch bar styling
  assert.match(stylesSrc, /\.kode-memory-batch-bar\.is-floating\{position:sticky;bottom:14px;/)
})

test('Scheme A pending view renders compact telemetry, 2-col cards, diff pair, clickable source session, and floating batch bar', () => {
  const openedSessions = []
  const summary = {
    max_energy: 15,
    stats: { pending: 2, active_facts: 12, facts: 12 },
    energy_by_author: [
      { author: 'bot:alpha', energy: 14.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha', bot_agent_type: 'codex' } },
      { author: 'bot:low', energy: 3.5, max: 15, subject: { type: 'bot', bot_id: 'low', bot_name: 'LowBot', bot_agent_type: 'claude' } },
    ],
    pending: [
      {
        id: 'prop-1',
        title: 'DSH plugin rebuild chain',
        kind: 'invariant',
        scope: 'project:kode',
        author: 'bot:alpha',
        confidence: 0.94,
        created: '2026-12-17T02:20:00Z',
        session: 'dsh-local/session-abc123',
        supersedes: 'mem-old-1',
        superseded_body: 'Refresh directly without rebuild.',
        body: 'Rebuild client bundle and restart before refresh.',
        tags: ['dsh', 'build'],
      },
      {
        id: 'prop-2',
        title: 'Avoid quirks mode color inheritance',
        kind: 'dead_end',
        scope: 'shared',
        author: 'bot:low',
        confidence: 0.88,
        created: '2026-12-17T01:10:00Z',
        body: 'Declare explicit table text color.',
        tags: ['css'],
      },
    ],
  }
  const harness = createMemoryHarness({
    summary,
    stateOverrides: { 10: new Set(['prop-1']) }, // selectedIds (tab 4, auditRefresh 5)
    openSession: id => openedSessions.push(id),
  })
  const tree = harness.render()

  // Scheme 1 TopBar: no redundant Layer 4 telemetry block; Layer 1 holds Git capsule + Auto-Digest + Refresh;
  // Layer 2 holds Tabs left + single-line energy strip right; Layer 3 queue bar holds Select-all (M).
  assert.equal(findAll(tree, n => n.props?.className === 'kode-memory-telemetry').length, 0)
  const brandControls = findAll(tree, n => n.props?.className === 'kode-memory-brand-controls')[0]
  assert.ok(findAll(brandControls, n => n.props?.className === 'kode-memory-git-capsule').length === 1)
  assert.ok(findAll(brandControls, n => n.props?.className === 'kode-digest-anchor').length === 1)

  const energyInline = findAll(tree, n => n.props?.className === 'kode-memory-energy-inline')[0]
  const energyPills = findAll(energyInline, n => n.props?.className === 'kode-memory-energy-pill')
  assert.equal(energyPills.length, 2)
  // Deducted energy sorts ascending: LowBot (3.5) before Alpha (14.0)
  assert.equal(energyPills[0].props['data-low'], 'true')
  assert.equal(energyPills[1].props['data-low'], undefined)

  // Queue sub-header select-all control on pending tab
  const queueBar = findAll(tree, n => n.props?.className === 'kode-memory-queue-bar')[0]
  assert.match(visibleText(queueBar), /待审批队列/)
  const selectAllBtn = findAll(queueBar, n => String(n.props?.className ?? '').includes('kode-memory-select-all'))
  assert.equal(selectAllBtn.length, 1)
  assert.equal(visibleText(selectAllBtn[0]), '全选 (2)')

  // Two-column card grid + kind attributes
  const grid = findAll(tree, n => n.props?.className === 'kode-agent-rows kode-memory-grid')
  assert.equal(grid.length, 1)
  const cards = findAll(grid[0], n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(cards.length, 2)
  assert.equal(cards[0].props['data-kind'], 'invariant')
  assert.equal(cards[0].props['data-selected'], 'true')
  assert.equal(cards[1].props['data-kind'], 'dead_end')

  // Diff pair rendered for superseded proposal
  const diffPairs = findAll(cards[0], n => n.props?.className === 'kode-memory-diff-pair')
  assert.equal(diffPairs.length, 1)
  assert.match(visibleText(diffPairs[0]), /旧记忆将被替代.*Refresh directly without rebuild\..*拟替换为新规则.*Rebuild client bundle/)

  // Clickable source session link in MemorySources
  const sessionLink = findAll(cards[0], n => n.props?.className === 'kode-memory-session-link')
  assert.equal(sessionLink.length, 1)
  sessionLink[0].props.onClick()
  assert.deepEqual(openedSessions, ['session-abc123'])

  // Floating sticky batch bar when items are selected
  const floatingBars = findAll(tree, n => n.props?.className === 'kode-memory-batch-bar is-floating')
  assert.equal(floatingBars.length, 1)
  assert.match(visibleText(floatingBars[0]), /已选中 1 条/)
  assert.match(visibleText(floatingBars[0]), /批量批准 \(1\)/)
  assert.match(visibleText(floatingBars[0]), /批量拒绝 \(1\)/)
})

test('Scheme A facts view supports graph inspector and 2-col list mode with health pills and locate action', () => {
  const factsPayload = {
    scopes: ['shared', 'project:kode'],
    scope_subjects: { 'project:kode': { type: 'project', project_name: 'kode' } },
    edges: [{ source: 'f1', target: 'f2', kind: 'related' }],
    facts: [
      {
        id: 'f1',
        title: 'Use server preferences over localStorage',
        kind: 'dead_end',
        scope: 'shared',
        author: 'bot:alpha',
        recall_count: 19,
        created: '2026-12-16T08:00:00Z',
        body: 'Persist UI mode through /api/kode/interface-preferences.',
        tags: ['dsh', 'persistence'],
        health: { needs_review: false, expired: false, useful_count: 5, invalid_count: 0 },
      },
      {
        id: 'f2',
        title: 'Legacy localStorage fallback',
        kind: 'recipe',
        scope: 'project:kode',
        author: 'bot:alpha',
        recall_count: 2,
        created: '2026-12-08T08:00:00Z',
        body: 'Legacy read path.',
        tags: ['legacy'],
        health: { needs_review: true, expired: false, useful_count: 0, invalid_count: 1 },
      },
    ],
  }
  const summary = { max_energy: 15, stats: { pending: 0, active_facts: 2 }, pending: [], energy_by_author: [] }

  // 1) Facts list mode (tab index 4 = 'facts', facts index 14 = { host:'local', value:factsPayload }, display index 19 = 'list'; auditRefresh sits at 5)
  const listHarness = createMemoryHarness({
    summary,
    stateOverrides: { 4: 'facts', 14: { host: 'local', value: factsPayload }, 19: 'list' },
  })
  const listTree = listHarness.render()
  assert.ok(findAll(listTree, n => n.props?.id === 'kode-memory-facts').length === 1)
  const queueBar = findAll(listTree, n => n.props?.className === 'kode-memory-queue-bar')[0]
  const modeSwitch = findAll(queueBar, n => n.props?.className === 'kode-memory-modes')
  assert.equal(modeSwitch.length, 1)
  assert.doesNotMatch(visibleText(queueBar), /已入库 2/, 'Layer 3 does not duplicate total count M from tab label')
  assert.match(visibleText(queueBar), /待复核 1/)
  assert.match(visibleText(queueBar), /累计命中 21/)

  const healthPills = findAll(listTree, n => String(n.props?.className ?? '').includes('kode-memory-health-pill'))
  assert.deepEqual(healthPills.map(p => p.props['data-health']), ['used', 'needs_review'])
  assert.ok(findAll(listTree, n => n.type === 'Button' && visibleText(n).includes('在星图中定位')).length === 2)
  assert.ok(findAll(listTree, n => n.type === 'Button' && visibleText(n).includes('确认仍有效')).length === 2)

  // 2) Facts graph mode with selected fact opens sticky inspector + neighbor jump button
  const graphHarness = createMemoryHarness({
    summary,
    stateOverrides: { 4: 'facts', 14: { host: 'local', value: factsPayload }, 19: 'graph', 20: 'f1' },
  })
  const graphTree = graphHarness.render()
  const canvas = findAll(graphTree, n => n.type === 'canvas' && n.props?.className === 'kode-memory-sphere')
  assert.equal(canvas.length, 1)
  assert.equal(canvas[0].props['aria-keyshortcuts'], 'ArrowUp ArrowDown ArrowLeft ArrowRight Enter 0')
  const inspector = findAll(graphTree, n => n.props?.className === 'kode-memory-inspector')
  assert.equal(inspector.length, 1)
  const neighbors = findAll(inspector[0], n => n.props?.className === 'kode-memory-neighbors')
  assert.equal(neighbors.length, 1)
  assert.match(visibleText(neighbors[0]), /关联记忆 \(1\)/)
  assert.match(visibleText(neighbors[0]), /Legacy localStorage fallback/)
})

const CHROME_PATH = resolveChrome()

function extractRealClientCss() {
  const chunks = []
  const runCssModule = src => {
    const styleNode = { textContent: '', remove() {} }
    vm.runInNewContext(src, {
      document: {
        createElement: () => styleNode,
        head: { append(node) { chunks.push(node.textContent) } },
      },
      ctx: { effect() {} },
      sidebarIconSize: 16,
      automationMask: '',
      pluginMask: '',
    })
  }
  runCssModule(stylesSrc)
  runCssModule(graphStylesSrc)
  return chunks.join('\n')
}

test('headless Chrome CSSOM: pending and facts tabs keep identical width & left (0px diff) across viewports, sidebar widths, and classic scrollbar overflow', { skip: !CHROME_PATH }, async () => {
  const realCss = extractRealClientCss()
  const dir = await mkdtemp(join(tmpdir(), 'kode-memory-tab-width-'))
  try {
    const htmlPath = join(dir, 'memory-tab-width.html')
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  :root {
    --dsw-alias-bg-base: #18191c;
    --dsw-alias-bg-module-platform: #22242a;
    --dsw-alias-settings-card-fill: #202227;
    --dsw-alias-settings-card-stroke: rgba(255,255,255,.12);
    --dsw-alias-border-l2: rgba(255,255,255,.12);
    --dsw-alias-label-primary: #f2f3f5;
    --dsw-alias-label-secondary: #b5bac1;
    --dsw-alias-label-tertiary: #8e9297;
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 10px;
    --dsw-radius-xl: 12px;
  }
  .test-shell { display: flex; width: 100vw; height: 100vh; overflow: hidden; }
  .test-sidebar { flex: none; height: 100%; background: #141518; }
  .test-center { flex: 1 1 auto; min-width: 0; height: 100%; overflow: hidden; }
  .kode-settings-main.sim-classic-scrollbar::-webkit-scrollbar { width: 15px; height: 15px; }
  .kode-settings-main.sim-classic-scrollbar::-webkit-scrollbar-thumb { background: rgba(160,160,160,.45); }
  .kode-settings-main.sim-classic-scrollbar::-webkit-scrollbar-track { background: transparent; }
  ul.kode-agent-rows { list-style: none; margin: 0; padding: 0; }
  .test-card-spacer { height: 220px; }
</style>
<style>${realCss}</style>
</head>
<body>
<div class="test-shell">
  <aside id="sidebar" class="test-sidebar" style="width:0px"></aside>
  <main id="center" class="test-center"></main>
</div>
<pre id="out"></pre>
<script>
const sidebar = document.getElementById('sidebar')
const center = document.getElementById('center')

function makeCards(count, prefix) {
  return Array.from({ length: count }, (_, idx) => \`
    <li class="kode-agent-row kode-memory-card" data-kind="\${idx % 2 ? 'recipe' : 'invariant'}">
      <div class="kode-memory-card-head">
        <span class="kode-agent-tag kode-memory-kind-pill">规范</span>
        <span class="kode-memory-author-meta">Bot · 置信度 0.90</span>
      </div>
      <strong class="kode-memory-title">\${prefix} #\${idx + 1}</strong>
      <pre class="kode-memory-body test-card-spacer">Content for \${prefix} #\${idx + 1}</pre>
    </li>
  \`).join('')
}

function renderMemoryHtml(state) {
  const isFacts = state.startsWith('facts')
  const sectionId = isFacts ? 'kode-memory-facts' : 'kode-memory-pending'
  let body = ''
  if (state === 'pendingEmpty') {
    body = \`<div class="kode-memory-content"><div class="kode-agent-row kode-memory-empty"><strong>暂无待审批的记忆提议</strong></div></div>\`
  } else if (state === 'pendingItems') {
    body = \`<div class="kode-memory-content"><div class="kode-memory-list-frame"><ul class="kode-agent-rows kode-memory-grid">\${makeCards(8, 'Pending')}</ul></div></div>\`
  } else if (state === 'factsEmpty') {
    body = \`<div class="kode-memory-content"><form class="kode-memory-search-bar"><div class="kode-memory-search-input-wrap"><input type="search" value=""></div><select><option>全部作用域</option></select><button type="submit">搜索</button></form><div class="kode-agent-row kode-memory-empty"><strong>暂无可显示的记忆</strong></div></div>\`
  } else if (state === 'factsList') {
    body = \`<div class="kode-memory-content"><form class="kode-memory-search-bar"><div class="kode-memory-search-input-wrap"><input type="search" value=""></div><select><option>全部作用域</option></select><button type="submit">搜索</button></form><div class="kode-memory-list-frame"><ul class="kode-agent-rows kode-memory-grid">\${makeCards(8, 'Fact')}</ul></div></div>\`
  } else if (state === 'factsGraphUnselected') {
    body = \`<div class="kode-memory-content"><form class="kode-memory-search-bar"><div class="kode-memory-search-input-wrap"><input type="search" value=""></div><select><option>全部作用域</option></select><button type="submit">搜索</button></form><div class="kode-memory-orbit"><div class="kode-memory-stage"><div class="kode-memory-map-top"><span>12 条记忆</span></div><canvas class="kode-memory-sphere"></canvas></div></div></div>\`
  } else if (state === 'factsGraphSelected') {
    body = \`<div class="kode-memory-content"><form class="kode-memory-search-bar"><div class="kode-memory-search-input-wrap"><input type="search" value=""></div><select><option>全部作用域</option></select><button type="submit">搜索</button></form><div class="kode-memory-orbit"><div class="kode-memory-stage"><div class="kode-memory-map-top"><span>12 条记忆</span></div><canvas class="kode-memory-sphere"></canvas></div><aside class="kode-memory-inspector"><div class="kode-memory-inspector-heading"><strong>记忆详情</strong></div><div class="kode-memory-card"><strong class="kode-memory-title">Selected fact</strong><pre class="kode-memory-body">Detail text</pre></div></aside></div></div>\`
  }
  return \`
    <div class="kode-settings-page kode-agent-settings kode-memory-page">
      <header class="kode-settings-brand">
        <span class="kode-settings-brand-avatar"></span>
        <div class="kode-settings-brand-meta"><h2>共享记忆</h2><p class="kode-memory-subtitle">跨伙伴提炼工程经验与避坑准则，审批后自动纳入跨会话检索与图谱关联</p></div>
        <div class="kode-memory-brand-controls">
          <div class="kode-memory-git-anchor"><div class="kode-memory-git-capsule" data-state="synced"><button type="button" class="kode-memory-git-main"><span class="kode-memory-status-dot" data-tone="ok"></span><span class="kode-memory-git-branch">main</span><span class="kode-memory-git-meta">· 已同步 10:43</span></button><button type="button" class="kode-memory-git-sync">↻</button></div></div>
          <div class="kode-digest-anchor"><button type="button" class="kode-digest-trigger"><span class="kode-digest-dot" data-enabled="true"></span>自动总结<span class="kode-digest-trigger-summary">已开启 · 子会话 + 空闲 10m</span>▾</button></div>
          <button type="button" class="kode-memory-refresh-btn"><span class="kode-memory-refresh-label">刷新</span></button>
        </div>
      </header>
      <div class="kode-settings-layout">
        <div class="kode-memory-toolbar">
          <nav class="kode-settings-nav">
            <button type="button" \${!isFacts ? 'aria-current="page"' : ''}>待审批 (4)</button>
            <button type="button" \${isFacts ? 'aria-current="page"' : ''}>已入库 (151)</button>
            <button type="button">整理与审计</button>
          </nav>
          <div class="kode-memory-energy-inline">
            <span class="kode-memory-energy-label">能量</span>
            <button type="button" class="kode-memory-energy-pill" data-state="deducted"><span class="kode-memory-energy-author">Codex</span><span class="kode-memory-energy-bar"><span style="width:90%"></span></span><span class="kode-memory-energy-val">13.5/15</span></button>
            <button type="button" class="kode-memory-energy-expand">+7 位满能 ▾</button>
          </div>
        </div>
        <section id="\${sectionId}" class="kode-settings-section">
          <div class="kode-memory-queue-bar">
            <div class="kode-memory-queue-left"><span class="kode-memory-queue-title">\${isFacts ? '已入库知识库' : '待审批队列'}</span><span class="kode-memory-queue-hint">\${isFacts ? '待复核 2 · 累计命中 418' : '按提交主体分组 · 批准后自动返还能量'}</span></div>
            <div class="kode-memory-queue-right">\${isFacts ? '<div class="kode-memory-modes"><button type="button" aria-pressed="true">列表</button><button type="button" aria-pressed="false">星图</button></div>' : '<button type="button" class="kode-memory-select-all">全选 (4)</button>'}</div>
          </div>
          \${body}
        </section>
      </div>
    </div>
  \`
}

const STATES = ['pendingEmpty', 'pendingItems', 'factsEmpty', 'factsList', 'factsGraphUnselected', 'factsGraphSelected']
const CONFIGS = [
  { key: 'noSidebar_overlay', sidebarWidth: 0, classic: false },
  { key: 'withSidebar212_overlay', sidebarWidth: 212, classic: false },
  { key: 'noSidebar_classic', sidebarWidth: 0, classic: true },
  { key: 'withSidebar212_classic', sidebarWidth: 212, classic: true },
]

const measurements = { viewport: { width: window.innerWidth, height: window.innerHeight }, configs: {}, siblings: {} }

for (const cfg of CONFIGS) {
  sidebar.style.width = cfg.sidebarWidth + 'px'
  center.innerHTML = \`<div id="main" class="kode-settings-main \${cfg.classic ? 'sim-classic-scrollbar' : ''}"></div>\`
  const main = document.getElementById('main')
  const byState = {}
  for (const state of STATES) {
    main.innerHTML = renderMemoryHtml(state)
    const page = main.querySelector('.kode-memory-page')
    const rect = page.getBoundingClientRect()
    const brandRect = page.querySelector('.kode-settings-brand').getBoundingClientRect()
    const queueRect = page.querySelector('.kode-memory-queue-bar').getBoundingClientRect()
    const cards = Array.from(main.querySelectorAll('.kode-memory-grid > .kode-memory-card')).slice(0, 2).map(el => {
      const r = el.getBoundingClientRect()
      return { width: r.width, left: r.left }
    })
    byState[state] = {
      width: rect.width,
      left: rect.left,
      topbarHeight: Math.round(queueRect.bottom - brandRect.top),
      subtitleDisplay: getComputedStyle(page.querySelector('.kode-memory-subtitle')).display,
      maxWidth: getComputedStyle(page).maxWidth,
      scrollbarGutter: getComputedStyle(main).scrollbarGutter,
      mainClientWidth: main.clientWidth,
      mainOffsetWidth: main.offsetWidth,
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      cards,
    }
  }
  measurements.configs[cfg.key] = byState
}

// Verify sibling pages inside .kode-settings-main keep their own widths untouched
sidebar.style.width = '0px'
center.innerHTML = '<div class="kode-settings-main"><div class="kode-settings-page kode-agent-settings kode-worktrees-page">Worktrees</div></div>'
const wtPage = center.querySelector('.kode-worktrees-page')
measurements.siblings.worktrees = { width: wtPage.getBoundingClientRect().width, maxWidth: getComputedStyle(wtPage).maxWidth }

center.innerHTML = '<div class="kode-settings-main kode-bot-settings-view"><div class="kode-settings-page kode-agent-settings kode-bot-settings">Bot settings</div></div>'
const botPage = center.querySelector('.kode-bot-settings')
measurements.siblings.botSettings = { width: botPage.getBoundingClientRect().width, maxWidth: getComputedStyle(botPage).maxWidth }

document.getElementById('out').textContent = JSON.stringify(measurements)
</script>
</body>
</html>`
    await writeFile(htmlPath, html, 'utf8')

    for (const [vpWidth, vpHeight] of [[1280, 900], [1440, 900]]) {
      const dumped = execFileSync(CHROME_PATH, [
        ...headlessArgs,
        '--disable-gpu',
        '--no-sandbox',
        `--window-size=${vpWidth},${vpHeight}`,
        '--dump-dom',
        `file://${htmlPath}`,
      ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
      const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
      assert.ok(match, `headless Chrome dumped CSSOM JSON for ${vpWidth}x${vpHeight}`)
      const data = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
      assert.equal(data.viewport.width, vpWidth)

      for (const [cfgKey, states] of Object.entries(data.configs)) {
        const base = states.pendingEmpty
        assert.equal(base.scrollbarGutter, 'stable', `${vpWidth}x${vpHeight} ${cfgKey}: scrollbar-gutter must be stable`)
        assert.equal(base.maxWidth, '1140px', `${vpWidth}x${vpHeight} ${cfgKey}: .kode-memory-page max-width must be 1140px`)

        if (cfgKey.endsWith('_classic')) {
          assert.ok(base.mainScrollHeight <= base.mainClientHeight, `${vpWidth}x${vpHeight} ${cfgKey}: pendingEmpty should not overflow vertically`)
          assert.ok(states.pendingItems.mainScrollHeight > states.pendingItems.mainClientHeight, `${vpWidth}x${vpHeight} ${cfgKey}: pendingItems should overflow vertically`)
          assert.ok(states.factsList.mainScrollHeight > states.factsList.mainClientHeight, `${vpWidth}x${vpHeight} ${cfgKey}: factsList should overflow vertically`)
          assert.equal(base.mainOffsetWidth - base.mainClientWidth, 15, `${vpWidth}x${vpHeight} ${cfgKey}: classic scrollbar gutter (15px) reserved even without overflow`)
        }

        for (const [stateName, snap] of Object.entries(states)) {
          assert.equal(snap.width, base.width, `${vpWidth}x${vpHeight} ${cfgKey} ${stateName}: width must match pendingEmpty (0px diff)`)
          assert.equal(snap.left, base.left, `${vpWidth}x${vpHeight} ${cfgKey} ${stateName}: left must match pendingEmpty (0px diff)`)
          assert.equal(snap.maxWidth, '1140px', `${vpWidth}x${vpHeight} ${cfgKey} ${stateName}: max-width stays 1140px`)
        }

        // Two-column card widths match identically between pending and facts list
        assert.equal(states.pendingItems.cards.length, 2)
        assert.equal(states.factsList.cards.length, 2)
        assert.equal(states.pendingItems.cards[0].width, states.pendingItems.cards[1].width, `${vpWidth}x${vpHeight} ${cfgKey}: pending 2-col card widths equal`)
        assert.equal(states.factsList.cards[0].width, states.factsList.cards[1].width, `${vpWidth}x${vpHeight} ${cfgKey}: facts 2-col card widths equal`)
        assert.equal(states.pendingItems.cards[0].width, states.factsList.cards[0].width, `${vpWidth}x${vpHeight} ${cfgKey}: pending vs facts card column width identical`)

        if (cfgKey.startsWith('noSidebar_')) {
          assert.equal(base.width, 1140, `${vpWidth}x${vpHeight} ${cfgKey}: full 1140px container width`)
          assert.ok(base.topbarHeight <= 150, `${vpWidth}x${vpHeight} ${cfgKey}: Scheme 1 TopBar height <= 150px (got ${base.topbarHeight}px)`)
          assert.equal(base.subtitleDisplay, 'block', `${vpWidth}x${vpHeight} ${cfgKey}: subtitle visible at 1140px`)
          assert.equal(states.pendingItems.cards[0].width, 564, `${vpWidth}x${vpHeight} ${cfgKey}: pending 2-col card width is 564px`)
          assert.equal(states.factsList.cards[0].width, 564, `${vpWidth}x${vpHeight} ${cfgKey}: facts 2-col card width is 564px`)
        }
      }

      // Sibling pages inside .kode-settings-main retain 960px (Worktrees) and 940px (Bot settings)
      assert.equal(data.siblings.worktrees.maxWidth, '960px')
      assert.equal(data.siblings.worktrees.width, 960)
      assert.equal(data.siblings.botSettings.maxWidth, '940px')
      assert.equal(data.siblings.botSettings.width, 940)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('durable auto digest records render timeline capsules and link proposals to review', () => {
  const panel = readFileSync(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')
  const opened = []
  const { definition, render } = vm.runInNewContext(
    panel.slice(panel.indexOf('  const digestConversationNode'), panel.indexOf('  function RelayTrigger')) +
      '\n;({ definition: digestConversationNode, render: DigestCapsule })',
    { h: (type, props, ...children) => ({ type, props, children }), kodeT: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name]), MemoryText: ({ value }) => value, openMemoryPage: target => opened.push(target) },
  )
  const event = { type: 'plugin:kode/auto-digest', seq: 42, data: { reason: 'submitted', trigger: 'child_report', preview: 'Serialize writes' } }
  assert.equal(definition.match[event.type](event).id, '42')
  const node = definition.buildViewNode({ key: 'digest:42', id: '42', state: definition.start(null, { event }) })
  assert.equal(node.anchorSeq, 42)
  const capsule = expand(render({ node }))
  assert.match(visibleText(capsule), /提炼 1 条待审经验.*Serialize writes/)
  findAll(capsule, item => item.type === 'button')[0].props.onClick()
  assert.equal(opened[0].tab, 'pending')
  const skipped = render({ node: { data: { reason: 'duplicate', trigger: 'child_report' } } })
  assert.match(visibleText(skipped), /已有相似记忆/)
  assert.equal(findAll(skipped, item => item.type === 'button').length, 0)
  const full = render({ node: { data: { reason: 'quota_exceeded', used: 12, max: 12 } } })
  assert.match(visibleText(full), /滚动 24 小时配额已满（12\/12）。审批待审记忆可立即释放配额/)
  findAll(full, item => item.type === 'button')[0].props.onClick()
  assert.equal(opened.at(-1).tab, 'pending')
  const sessionFull = render({ node: { data: { reason: 'session_quota_exceeded', used: 2, max: 2 } } })
  assert.match(visibleText(sessionFull), /此会话的待审记忆已达上限（2\/2）/)

  for (const [reason, expected] of [
    ['quota_exceeded', /滚动 24 小时配额已满/],
    ['cooldown', /拒绝冷却期/],
    ['out_of_energy', /能量不足（0.5\/15）/],
  ]) {
    assert.match(visibleText(render({ node: { data: { reason, energy: 0.5 } } })), expected)
  }
})

test('inline digest follows the disabled memory setting and partner controls match policy rows', () => {
  const settings = { enabled: true, on_child_report: true, idle_minutes: 10, max_daily_proposals: 4, bot_overrides: { fixture: [] } }
  let initial = settings
  const scope = {
    React: { Fragment: 'fragment' },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    kodeT: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name]),
    useState: value => [value === null ? initial : value, () => {}],
    useEffect() {},
    useRef: () => ({ current: null }),
    FastSwitch: 'FastSwitch',
    KodeSelect: 'KodeSelect',
    BotSegmentedChoice: 'BotSegmentedChoice',
    BOT_MEMORY_MODES: [{ value: null }, { value: true }, { value: false }],
  }
  const render = vm.runInNewContext(memoryPageSrc.slice(memoryPageSrc.indexOf('  function DigestSettings('), memoryPageSrc.indexOf('  function KodeMemoryPage(')) +
    '\nDigestSettings', scope)
  const inline = render({ memoryDisabled: true })
  assert.match(visibleText(inline), /开启共享记忆后生效/)
  assert.equal(findAll(inline, node => node.type === 'FastSwitch').length, 2)
  assert.equal(findAll(inline, node => node.type === 'button').length, 4)
  const [quota, language] = findAll(inline, node => node.type === 'KodeSelect')
  assert.equal(language.props.value, '')
  assert.ok(language.props.disabled)
  assert.ok(language.props.options.some(option => option.value === 'ja'))
  assert.ok(quota.props.disabled)
  assert.deepEqual(Array.from(quota.props.options, option => option.value), Array.from({ length: 50 }, (_, index) => index + 1))
  assert.match(visibleText(inline), /审批通过会释放配额/)
  assert.ok(findAll(inline, node => ['FastSwitch', 'button'].includes(node.type)).every(node => node.props.disabled))
  // Plan A layout: status rides with the switch, both knob groups get an h4,
  // the quota select is styled, and the energy telemetry is out of settings copy.
  const head = findAll(inline, node => String(node.props.className).includes('kode-digest-head'))[0]
  assert.match(visibleText(head), /自动总结记忆.*已开启 · 子会话 \+ 空闲 10m/)
  assert.equal(findAll(head, node => String(node.props.className).includes('kode-digest-head-status'))[0].props['data-enabled'], true)
  const groups = findAll(inline, node => node.type === 'section' && String(node.props.className).includes('kode-digest-group'))
  assert.equal(groups.length, 2)
  assert.deepEqual(groups.map(group => visibleText(findAll(group, node => node.type === 'h4')[0])), ['触发时机', '滚动 24 小时配额'])
  assert.match(quota.props.triggerClassName, /kode-digest-select/)
  assert.equal(quota.props.label, '滚动 24 小时配额')
  assert.equal(quota.props.variant, 'pill')
  assert.equal(quota.props.align, 'end')
  assert.equal(findAll(inline, node => String(node.props.className).includes('kode-digest-choices')).length, 1)
  assert.match(visibleText(inline), /每日提议上限/)
  assert.match(visibleText(inline), /支持全部 Agent 后端。父会话在子会话汇报/)
  assert.doesNotMatch(visibleText(inline), /能量（满格 15）/)
  assert.match(graphStylesSrc, /\.kode-digest-row-copy\{flex:1 1 220px/)
  assert.match(graphStylesSrc, /\.kode-digest-select\{min-width:72px/)
  assert.match(graphStylesSrc, /\.kode-digest-choices\{border:1px solid/)
  assert.match(graphStylesSrc, /@media\(max-width:600px\)\{[^\n]*\.kode-digest-row-copy\{flex-basis:100%/)
  const bot = render({ botId: 'fixture' })
  assert.match(bot.props.className, /kode-bot-memory-row/)
  assert.match(visibleText(bot), /全局自动总结 · 已开启 · 子会话 \+ 空闲 10m/)
  assert.equal(findAll(bot, node => node.type === 'BotSegmentedChoice')[0].props.value, false)
  initial = { ...settings, enabled: false }
  assert.match(visibleText(render({ botId: 'fixture' })), /全局自动总结 · 已关闭/)
  // A switched-off digest keeps its master switch usable but disables every knob.
  const off = render({})
  const [master, child] = findAll(off, node => node.type === 'FastSwitch')
  assert.equal(master.props.disabled, false)
  assert.equal(child.props.disabled, true)
  assert.ok(findAll(off, node => node.type === 'button').every(node => node.props.disabled))
  assert.ok(findAll(off, node => node.type === 'KodeSelect')[0].props.disabled)
})

test('Rule/Why/How renders as separated vertical rows and keeps ordered list numbering continuous across code blocks', () => {
  const body = `**Rule:** 修改 \`kode/integrations/dsh/src/agent-client/\` 下任何脚本后，必须运行 \`deploy-local.sh\` 同步打包。

**Why:** 缓存带 hash 的 bundle 导致失步，详见 [[01M6E3PYK2YGCG59WWKHVNZ6CD|部署脚本总规]]。

**How:**
1. 本地验证修改并确保 \`npm test\` 通过
2. 执行统一部署命令：
\`\`\`bash
bash kode/integrations/dsh/scripts/deploy-local.sh --verify
# line 2
KODE_SKIP_BRIDGE=1 bash kode/integrations/dsh/scripts/deploy-local.sh
# line 4
tail -n 80 ~/Library/Logs/kode/dsh-plugin.log
# line 6
\`\`\`
3. 参见 [DSH 插件打包说明](https://docs.kode.internal/dsh/bundle-pipeline#cache-busting) 确认版本号已递增。`

  const harness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 1, active_facts: 0 },
      energy_by_author: [],
      pending: [{
        id: '01MAG9P1X8K2M4N7R3T5V8W0AB',
        title: 'macOS DSH 插件构建规范',
        kind: 'gotcha',
        scope: 'project:kode',
        author: 'bot:helper',
        confidence: 0.92,
        created: '2026-12-24T10:20:00Z',
        body,
        tags: ['deploy', 'dsh'],
      }],
    },
  })
  const tree = harness.render()

  // Separated vertical Rule/Why/How rows
  const sectionRows = findAll(tree, n => n.props?.className === 'kode-mem-section-row')
  assert.deepEqual(sectionRows.map(r => r.props['data-section']), ['Rule', 'Why', 'How'])
  for (const row of sectionRows) {
    assert.equal(findAll(row, n => n.props?.className === 'kode-mem-section-rail').length, 1)
    assert.equal(findAll(row, n => n.props?.className === 'kode-mem-section-content').length, 1)
  }

  // Ordered list in How keeps all 3 steps inside ONE <ol>, with the 6-line code block nested inside step 2
  const howRow = sectionRows[2]
  const ols = findAll(howRow, n => n.type === 'ol')
  assert.equal(ols.length, 1, 'code block between step 2 and step 3 must not split <ol> or reset numbering to 1')
  const lis = findAll(ols[0], n => n.type === 'li')
  assert.equal(lis.length, 3)
  const nestedCode = findAll(lis[1], n => n.props?.className === 'kode-mem-codeblock')
  assert.equal(nestedCode.length, 1, 'fenced code block belongs inside list item 2')
  assert.equal(nestedCode[0].props['data-folded'], 'true', 'code blocks > 5 lines start folded')
  assert.match(visibleText(nestedCode[0]), /bash · 6 行[\s\S]*展开全部 6 行代码/)

  // Even when author repeats "1." after a fenced code block, parser still keeps ONE continuous <ol>
  const parsedRepeat = harness.parseMemorySections('**How:**\n1. First\n2. Second\n```sh\necho hi\n```\n1. Third')
  assert.equal(parsedRepeat.sections.length, 1)
  assert.equal(parsedRepeat.sections[0].blocks.length, 1)
  assert.equal(parsedRepeat.sections[0].blocks[0].type, 'ol')
  assert.equal(parsedRepeat.sections[0].blocks[0].items.length, 3)
  assert.equal(parsedRepeat.sections[0].blocks[0].items[1].blocks[0].type, 'code')

  // Standalone <ol> starting at 3 preserves start={3}
  const parsedStart = harness.parseMemorySections('3. Continue step three\n4. Step four')
  assert.equal(parsedStart.preamble[0].type, 'ol')
  assert.equal(parsedStart.preamble[0].start, 3)

  // Strict canonical multiline "**Rule:**\n...\n\n**Why:**\n...\n\n**How:**\n..." splits into 3 rows; fenced markers stay literal
  const parsedCanonical = harness.parseMemorySections('**Rule:**\nUse `foo` only.\n\n**Why:**\nAvoid race.\n```md\n**How:** literal inside fence\n```\n\n**How:**\n1. Run `bar`.')
  assert.deepEqual(Array.from(parsedCanonical.sections, s => s.key), ['Rule', 'Why', 'How'])
  assert.equal(parsedCanonical.sections[1].blocks.at(-1).type, 'code')
  assert.equal(parsedCanonical.sections[1].blocks.at(-1).code, '**How:** literal inside fence')

  // Lossless clamp uses fade mask (max-height:152px), never -webkit-line-clamp, and supports @container(max-width:480px)
  assert.match(stylesSrc, /@container \(max-width:480px\)\{\.kode-mem-section-row\{grid-template-columns:minmax\(0,1fr\)/)
  assert.match(graphStylesSrc, /\.kode-memory-card \.kode-memory-body\[data-clamped\]\{position:relative;max-height:152px;overflow:hidden\}/)
  assert.doesNotMatch(graphStylesSrc, /-webkit-line-clamp/)
  const memoryCssSlice = stylesSrc.slice(stylesSrc.indexOf('.kode-memory-page{'), stylesSrc.indexOf('html[data-kode-embed]'))
  assert.doesNotMatch(memoryCssSlice, /--dsw-alias-bg-surface-l1|--dsw-alias-state-warning-primary/)
})

test('safe Markdown neutralizes XSS HTML, blocks dangerous protocols, downgrades images, and preserves bare paths', () => {
  const maliciousBody = [
    '**Rule:** Raw <img src=x onerror=alert(1)> and <script>alert(2)</script> must stay text.',
    'Links: [ok](https://example.com/docs), [js](javascript:alert(1)), [data](data:text/html,<svg>), [vbs](vbscript:msgbox).',
    'Images: ![diagram](https://evil.io/pixel.png) and ![bad](javascript:alert(3)).',
    'Paths: foo_bar/baz_qux and crates/**/src/my_file.rs with **bold text**.',
  ].join('\n\n')
  const harness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 1, active_facts: 0 },
      energy_by_author: [],
      pending: [{
        id: 'sec-1',
        title: 'Security boundary',
        kind: 'invariant',
        scope: 'shared',
        author: 'bot:sec',
        confidence: 0.9,
        created: '2026-12-25T00:00:00Z',
        body: maliciousBody,
      }],
    },
  })
  const tree = harness.render()
  assert.equal(findAll(tree, n => n.type === 'img').length, 0, 'images must never auto-fetch via <img>')
  assert.equal(findAll(tree, n => n.type === 'script').length, 0, 'raw <script> must never become an element')

  const links = findAll(tree, n => n.type === 'a')
  assert.deepEqual(links.map(a => a.props.href), ['https://example.com/docs', 'https://evil.io/pixel.png'])
  for (const a of links) {
    assert.equal(a.props.target, '_blank')
    assert.equal(a.props.rel, 'noopener noreferrer')
  }
  assert.match(visibleText(links[1]), /\[图片: diagram\]/)

  const blocked = findAll(tree, n => n.props?.className === 'kode-mem-md-blocked')
  assert.deepEqual(blocked.map(visibleText), ['js', 'data', 'vbs', 'bad'])

  // Raw HTML stays verbatim text and bare paths with underscores/globstars are not turned into emphasis
  const stageText = visibleText(findAll(tree, n => n.props?.className === 'kode-memory-card-stage')[0])
  assert.match(stageText, /<img src=x onerror=alert\(1\)>/)
  assert.match(stageText, /<script>alert\(2\)<\/script>/)
  assert.match(stageText, /foo_bar\/baz_qux/)
  assert.match(stageText, /crates\/\*\*\/src\/my_file\.rs/)
  assert.equal(findAll(tree, n => n.type === 'em' || n.type === 'i').length, 0)
  const strongs = findAll(tree, n => n.type === 'strong' && visibleText(n) === 'bold text')
  assert.equal(strongs.length, 1)
})

test('[[id]] chips locate & highlight on facts tab, show notice when filtered out, and open Esc-dismissible preview on pending tab', async () => {
  const factsPayload = {
    scopes: ['shared', 'project:kode'],
    scope_subjects: { 'project:kode': { type: 'project', project_name: 'kode' } },
    edges: [],
    facts: [
      {
        id: '01M6E3PYK2YGCG59WWKHVNZ6CD',
        title: '部署脚本总规',
        kind: 'recipe',
        scope: 'project:kode',
        author: 'bot:alpha',
        recall_count: 10,
        created: '2026-12-20T08:00:00Z',
        body: '**Rule:** 参考 [[01M2PV1Q6AP7EZTWJYRRNEH229|rAF 攒批]] 与 [[01MISSING99999999999999999|缺失条目]]。',
        health: { needs_review: false, expired: false, useful_count: 5, invalid_count: 0 },
      },
      {
        id: '01M2PV1Q6AP7EZTWJYRRNEH229',
        title: 'rAF 攒批机制',
        kind: 'gotcha',
        scope: 'project:kode',
        author: 'bot:alpha',
        recall_count: 4,
        created: '2026-12-21T08:00:00Z',
        body: '**Why:** 避免高频重渲染。',
        health: { needs_review: false, expired: false, useful_count: 2, invalid_count: 0 },
      },
    ],
  }
  const summary = {
    max_energy: 15,
    stats: { pending: 1, active_facts: 2 },
    energy_by_author: [],
    pending: [{
      id: '01MAG9P1X8K2M4N7R3T5V8W0AB',
      title: '构建规范提议',
      kind: 'gotcha',
      scope: 'project:kode',
      author: 'bot:alpha',
      confidence: 0.9,
      created: '2026-12-24T10:00:00Z',
      body: '**Why:** 参见 [[01M6E3PYK2YGCG59WWKHVNZ6CD|部署脚本总规]] 与 [[01NOACCESS1234567890123456]]。',
    }],
  }

  // 1) Facts tab: click visible target highlights card; click missing target shows restrained notice
  const factsHarness = createMemoryHarness({
    summary,
    stateOverrides: { 4: 'facts', 14: { host: 'local', value: factsPayload }, 15: 'deploy', 19: 'list' },
  })
  let tree = factsHarness.render()
  const refChips = findAll(tree, n => n.props?.className === 'kode-mem-ref-chip')
  assert.equal(refChips.length, 2)
  await refChips[0].props.onClick({ stopPropagation() {} })
  tree = factsHarness.render()
  const cards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(cards[1].props['data-highlighted'], 'true', 'target fact card gets highlighted')

  await refChips[1].props.onClick({ stopPropagation() {} })
  tree = factsHarness.render()
  const refNotice = findAll(tree, n => n.props?.className === 'kode-memory-ref-notice')
  assert.equal(refNotice.length, 1)
  assert.match(visibleText(refNotice[0]), /不在当前视图或筛选范围内/)
  assert.match(visibleText(refNotice[0]), /重置筛选/)

  // 2) Pending tab: click [[id]] fetches facts and opens read-only floating preview; Esc closes it
  const pendingHarness = createMemoryHarness({
    summary,
    runEffects: true,
    fetchResponse: url => url.includes('view=facts') ? factsPayload : {},
  })
  tree = pendingHarness.render()
  const pendingChips = findAll(tree, n => n.props?.className === 'kode-mem-ref-chip')
  assert.equal(pendingChips.length, 2)
  await pendingChips[0].props.onClick({ stopPropagation() {} })
  tree = pendingHarness.render()
  let preview = findAll(tree, n => n.props?.className === 'kode-memory-ref-preview')
  assert.equal(preview.length, 1)
  assert.equal(preview[0].props.role, 'dialog')
  assert.match(visibleText(preview[0]), /部署脚本总规/)

  // Esc key closes floating preview
  pendingHarness.dispatchDocEvent('keydown', { key: 'Escape', stopPropagation() {} })
  tree = pendingHarness.render()
  assert.equal(findAll(tree, n => n.props?.className === 'kode-memory-ref-preview').length, 0)

  // Missing / no-permission ID shows restrained fallback text
  await pendingChips[1].props.onClick({ stopPropagation() {} })
  tree = pendingHarness.render()
  preview = findAll(tree, n => n.props?.className === 'kode-memory-ref-preview')
  assert.equal(preview.length, 1)
  assert.match(visibleText(preview[0]), /未找到对应记忆，或当前无权限查看该条目/)
})

test('pending overflow ⋯ menu hides destructive blacklist, supports Esc/outside close, and supersedes spans full width with diff mode switch', () => {
  class ClassLocaleRuntime {
    constructor(active) {
      this.active = active
      this.revision = 1
      this.listeners = new Set()
    }
    subscribe(fn) {
      this.listeners.add(fn)
      return () => this.listeners.delete(fn)
    }
    getSnapshot() {
      return { active: this.active, revision: this.revision }
    }
  }
  const localeService = new ClassLocaleRuntime('zh-CN')
  const harness = createMemoryHarness({
    kodeLocaleRuntime: localeService,
    runEffects: true,
    summary: {
      max_energy: 15,
      stats: { pending: 1, active_facts: 2 },
      energy_by_author: [],
      pending: [{
        id: '01MAG9P2C4E6G8K0M2P4R6STUV',
        title: '共享记忆 Markdown 安全边界规范',
        kind: 'invariant',
        scope: 'project:kode',
        author: 'bot:opus',
        confidence: 0.95,
        created: '2026-12-25T02:42:00Z',
        supersedes: '01M4K9XZ2P8QTR7V3W5N8B1C6D',
        superseded_body: '**Rule:** 仅使用 `<pre>` 展示纯文本。\n**Why:** 防止 <script> 注入。',
        body: '**Rule:** 支持安全子集 Markdown 渲染，严禁原始 HTML。\n**Why:** 提升可读性并防止 <script> 注入。',
        tags: ['markdown', 'security'],
      }],
    },
  })

  let tree = harness.render()
  const card = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')[0]
  assert.equal(card.props['data-pending'], 'true')
  assert.equal(card.props['data-span'], 'true', 'supersedes card spans full 2-column width')

  // Diff bar switches split <-> unified and renders word-level del/ins with safe inline code & escaped HTML
  const diffPair = () => findAll(tree, n => n.props?.className === 'kode-memory-diff-pair')[0]
  assert.equal(diffPair().props['data-mode'], 'split')
  assert.ok(findAll(diffPair(), n => n.type === 'del' && n.props?.className === 'kode-mem-diff-del').length > 0)
  assert.ok(findAll(diffPair(), n => n.type === 'ins' && n.props?.className === 'kode-mem-diff-add').length > 0)
  assert.equal(findAll(diffPair(), n => n.type === 'script').length, 0)
  assert.ok(findAll(diffPair(), n => n.type === 'code' && visibleText(n) === '<pre>').length >= 1)

  const unifiedBtn = findAll(tree, n => n.type === 'button' && visibleText(n) === '统一视图')[0]
  unifiedBtn.props.onClick()
  tree = harness.render()
  assert.equal(diffPair().props['data-mode'], 'unified')

  // Primary footer keeps 批准 / 编辑 / 拒绝 + ⋯ overflow trigger (no bare 拉黑 button)
  const actions = findAll(tree, n => n.props?.className === 'kode-memory-actions')[0]
  assert.deepEqual(
    findAll(actions, n => n.type === 'Button').map(visibleText),
    ['批准', '编辑', '拒绝', '⋯'],
  )
  const moreBtn = findAll(actions, n => String(n.props?.className ?? '').includes('kode-memory-more-trigger'))[0]
  assert.equal(moreBtn.props['aria-haspopup'], 'menu')
  assert.equal(moreBtn.props['aria-expanded'], false)

  // Open overflow menu -> shows Copy full ID + Blacklist (-2.0 energy)
  moreBtn.props.onClick({ stopPropagation() {} })
  tree = harness.render()
  let menu = findAll(tree, n => n.props?.className === 'kode-memory-more-menu')
  assert.equal(menu.length, 1)
  assert.equal(menu[0].props.role, 'menu')
  assert.deepEqual(findAll(menu[0], n => n.props?.role === 'menuitem').map(visibleText), ['复制完整 ID', '拉黑（扣 2.0 能量）'])

  // Esc closes overflow menu
  harness.dispatchDocEvent('keydown', { key: 'Escape', stopPropagation() {} })
  tree = harness.render()
  assert.equal(findAll(tree, n => n.props?.className === 'kode-memory-more-menu').length, 0)

  // Reopen and click Blacklist -> opens confirmation form
  findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-more-trigger'))[0].props.onClick({ stopPropagation() {} })
  tree = harness.render()
  const blacklistItem = findAll(tree, n => n.props?.role === 'menuitem' && n.props?.className === 'is-danger')[0]
  blacklistItem.props.onClick()
  tree = harness.render()
  const form = findAll(tree, n => n.props?.className === 'kode-memory-reason-form')
  assert.equal(form.length, 1)
  assert.match(visibleText(form[0]), /拉黑原因（将额外扣除 2\.0 能量）/)
})

test('P1-1 & P2-4: supersedes Diff preserves inline syntax without bare backticks and renders lists and fenced code blocks', () => {
  const oldBody = [
    '**Rule:** 严格使用 **旧规则** 处理，参见 [旧文档](https://docs.kode.internal/v1) 与 [[01AAA111111111111111111111|旧规范]]。',
    '**How:**',
    '1. 调用 `memoryInline()` 然后继续。',
    '```bash',
    'npm test',
    '```',
  ].join('\n')
  const newBody = [
    '**Rule:** 严格使用 **新安全规则** 处理，参见 [新文档](https://docs.kode.internal/v2) 与 [[01BBB222222222222222222222|新规范]]。',
    '**How:**',
    '1. 调用 `memoryInline({ ops })` 然后继续。',
    '```bash',
    'npm run i18n:check',
    'npm test',
    '```',
  ].join('\n')

  const harness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 1, active_facts: 0 },
      energy_by_author: [],
      pending: [{
        id: 'diff-ast-1',
        title: 'AST-safe block diff',
        kind: 'invariant',
        scope: 'project:kode',
        author: 'bot:opus',
        confidence: 0.96,
        created: '2026-12-25T05:00:00Z',
        supersedes: '01OLD000000000000000000000',
        superseded_body: oldBody,
        body: newBody,
      }],
    },
  })
  const tree = harness.render()
  const newBox = findAll(tree, n => n.props?.className === 'kode-memory-diff-box is-new')[0]
  const oldBox = findAll(tree, n => n.props?.className === 'kode-memory-diff-box is-old')[0]

  // Zero bare backticks, bold markers, or broken ref brackets on either side
  assert.doesNotMatch(visibleText(oldBox), /`|\*\*|\[\[|\]\]/, 'old diff side must not leak raw inline syntax')
  assert.doesNotMatch(visibleText(newBox), /`|\*\*|\[\[|\]\]/, 'new diff side must not leak raw inline syntax')

  // Inserted "{ ops }" is rendered inside <code> as <ins>
  const newHow = findAll(newBox, n => n.props?.className === 'kode-mem-section-row' && n.props?.['data-section'] === 'How')[0]
  const newHowOl = findAll(newHow, n => n.type === 'ol')
  assert.equal(newHowOl.length, 1, 'How diff preserves <ol> list structure')
  const newInlineCodes = findAll(newHowOl[0], n => n.type === 'code' && visibleText(n).includes('memoryInline'))
  assert.equal(newInlineCodes.length, 1)
  const insInsideCode = findAll(newInlineCodes[0], n => n.type === 'ins')
  assert.ok(insInsideCode.length >= 1, 'inserted characters inside backtick span render inside <code>')
  assert.match(insInsideCode.map(visibleText).join(''), /\{ ops \}/)

  // Fenced code block inside diff renders as real MemoryCodeBlock with diff-marked lines
  const diffCodeBlocks = findAll(newHow, n => n.props?.className === 'kode-mem-codeblock')
  assert.equal(diffCodeBlocks.length, 1, 'fenced code block in diff renders as MemoryCodeBlock')
  assert.ok(findAll(diffCodeBlocks[0], n => n.type === 'ins' && visibleText(n).includes('npm run i18n:check')).length >= 1)

  // Bold, link, and [[id|label]] ref chip in Rule diff remain intact and highlighted
  const newRule = findAll(newBox, n => n.props?.className === 'kode-mem-section-row' && n.props?.['data-section'] === 'Rule')[0]
  const strongEl = findAll(newRule, n => n.type === 'strong')[0]
  assert.ok(strongEl && findAll(strongEl, n => n.type === 'ins').length >= 1, 'bold diff highlights inside <strong>')
  const linkEl = findAll(newRule, n => n.type === 'a')[0]
  assert.equal(linkEl.props.href, 'https://docs.kode.internal/v2')
  assert.equal(linkEl.props.rel, 'noopener noreferrer')
  const refChip = findAll(newRule, n => n.props?.className === 'kode-mem-ref-chip')[0]
  assert.equal(refChip.props['data-ref-id'], '01BBB222222222222222222222')
})

test('P2-2: inline & section scanners stay strictly linear O(n) on 32KiB adversarial inputs', () => {
  const harness = createMemoryHarness()
  const spaces = ' '.repeat(32000) + '**Why:** tail'
  const openBrackets = '['.repeat(32000)
  const linkStarts = '[abc]('.repeat(16000)
  const nestedOpen = '['.repeat(16000) + '](https://example.com)'
  const boldNoise = '**a '.repeat(8000)

  const t0 = performance.now()
  harness.parseMemorySections(spaces)
  harness.memoryInline(openBrackets)
  harness.memoryInline(linkStarts)
  harness.memoryInline(nestedOpen)
  harness.memoryInline(boldNoise)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 200, `expected linear O(n) scan < 200ms on 32KiB adversarial inputs, got ${elapsed.toFixed(1)}ms`)
})

test('P2-3 & P3-5: block parser handles blank-line dual code blocks, trailing code block, nested UL/OL, and 0-start OL', () => {
  const harness = createMemoryHarness()

  // 1) Dual code blocks separated by blank lines inside OL
  const dual = harness.parseMemorySections([
    '1. Step one',
    '2. Step two:',
    '',
    '```bash',
    'echo first',
    '```',
    '',
    '```bash',
    'echo second',
    '```',
    '',
    '3. Step three',
  ].join('\n'))
  assert.equal(dual.preamble.length, 1)
  assert.equal(dual.preamble[0].type, 'ol')
  assert.equal(dual.preamble[0].items.length, 3)
  assert.equal(dual.preamble[0].items[1].blocks.length, 2)
  assert.deepEqual(Array.from(dual.preamble[0].items[1].blocks, b => b.type), ['code', 'code'])

  // 2) Trailing code block after last item with blank line
  const trailing = harness.parseMemorySections('1. First\n2. Final:\n\n```sh\ndone\n```')
  assert.equal(trailing.preamble.length, 1)
  assert.equal(trailing.preamble[0].items.length, 2)
  assert.equal(trailing.preamble[0].items[1].blocks.length, 1)
  assert.equal(trailing.preamble[0].items[1].blocks[0].type, 'code')

  // 3) Mixed UL inside OL and same-type OL inside OL
  const nested = harness.parseMemorySections([
    '1. Outer A',
    '  - Sub bullet 1',
    '  - Sub bullet 2',
    '2. Outer B',
    '  1. Nested step 1',
    '  2. Nested step 2',
  ].join('\n'))
  assert.equal(nested.preamble.length, 1)
  assert.equal(nested.preamble[0].type, 'ol')
  assert.equal(nested.preamble[0].items.length, 2)
  assert.equal(nested.preamble[0].items[0].blocks[0].type, 'ul')
  assert.equal(nested.preamble[0].items[0].blocks[0].items.length, 2)
  assert.equal(nested.preamble[0].items[1].blocks[0].type, 'ol')
  assert.equal(nested.preamble[0].items[1].blocks[0].items.length, 2)

  // 4) P3-5: 0. ordered list start preserved as start={0}
  const zeroStart = harness.parseMemorySections('0. Zero\n1. One')
  assert.equal(zeroStart.preamble[0].type, 'ol')
  assert.equal(zeroStart.preamble[0].start, 0)
})

test('User UI & P3-6/7/8: unified rationale/source left-rail rows, real proposer avatar, refCacheVersion, timer cleanup, and a11y focus', async () => {
  const factsPayload = {
    scopes: ['project:kode'],
    scope_subjects: { 'project:kode': { type: 'project', project_name: 'kode' } },
    edges: [],
    facts: [{
      id: '01M6E3PYK2YGCG59WWKHVNZ6CD',
      title: '部署总规标题',
      kind: 'recipe',
      scope: 'project:kode',
      scope_subject: { type: 'project', project_name: 'kode' },
      subject: { type: 'bot', bot_id: 'helper', bot_name: '小邹 · 构建助手', bot_avatar: 'avatars/helper', bot_agent_type: 'claude' },
      author: 'bot:helper',
      recall_count: 8,
      created: '2026-12-24T10:00:00Z',
      session: 'dsh-local/session-fact-1',
      body: '**Rule:** 统一走 deploy-local.sh。',
      health: { needs_review: false, expired: false, useful_count: 5, invalid_count: 0 },
    }],
  }
  const summary = {
    max_energy: 15,
    stats: { pending: 1, active_facts: 1 },
    energy_by_author: [
      { author: 'bot:helper', energy: 12.5, max: 15, subject: { type: 'bot', bot_id: 'helper', bot_name: '小邹 · 构建助手', bot_avatar: 'avatars/helper', bot_agent_type: 'claude' } },
    ],
    pending: [{
      id: '01PEND11111111111111111111',
      title: '统一构建流程',
      kind: 'gotcha',
      scope: 'project:kode',
      scope_subject: { type: 'project', project_name: 'kode' },
      subject: { type: 'bot', bot_id: 'helper', bot_name: '小邹 · 构建助手', bot_avatar: 'avatars/helper', bot_agent_type: 'claude' },
      author: 'bot:helper',
      confidence: 0.92,
      created: '2026-12-24T11:00:00Z',
      session: 'dsh-local/session-pend-9',
      applies_to: ['kode/integrations/dsh/src/agent-client/*'],
      rationale: '防止手动覆盖导致缓存失步。',
      body: '**Why:** 参见 [[01M6E3PYK2YGCG59WWKHVNZ6CD]]。',
    }],
  }

  const harness = createMemoryHarness({
    summary,
    runEffects: true,
    fetchResponse: url => url.includes('view=facts') ? factsPayload : summary,
  })
  let tree = harness.render()

  // 1) Proposer real AgentAvatar rendered in card header via MemorySubject
  const card = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')[0]
  const authorSubject = findAll(card, n => n.props?.className === 'kode-memory-author-subject')
  assert.equal(authorSubject.length, 1)
  const avatarInHeader = findAll(authorSubject[0], n => n.type === 'AgentAvatar')
  assert.equal(avatarInHeader.length, 1, 'proposer avatar renders via AgentAvatar in pending card header')
  assert.equal(avatarInHeader[0].props.profile.type, 'claude')
  assert.match(avatarInHeader[0].props.profile.avatar.url, /avatars%2Fhelper/)
  assert.match(visibleText(authorSubject[0]), /小邹 · 构建助手/)

  // 2) Unified left-rail rows for 提议理由 and 来源会话 matching Rule/Why/How geometry
  const metaRows = findAll(card, n => String(n.props?.className ?? '').includes('kode-mem-section-row') && n.props?.['data-section'] === 'meta')
  assert.equal(metaRows.length, 2)
  assert.deepEqual(
    metaRows.map(r => visibleText(findAll(r, n => n.props?.className === 'kode-mem-section-pill')[0])),
    ['提议理由', '来源会话'],
  )

  // 3) P3-6 & P3-8: clicking [[id]] updates refCacheVersion (refMap resolves title) and Esc restores focus to opener
  let openerFocused = false
  const fakeOpener = { focus() { openerFocused = true } }
  const chip = findAll(card, n => n.props?.className === 'kode-mem-ref-chip')[0]
  assert.doesNotMatch(visibleText(chip), /部署总规标题/, 'before fetch, bare [[id]] shows short id')
  await chip.props.onClick({ stopPropagation() {}, currentTarget: fakeOpener })
  tree = harness.render()
  const preview = findAll(tree, n => n.props?.className === 'kode-memory-ref-preview')[0]
  assert.equal(preview.props['aria-modal'], 'false')
  // After cache fetch incremented refCacheVersion, ref chip now resolves the fact title from refMap!
  assert.equal(harness.states.get(27), 1, 'refCacheVersion incremented after cache write')
  const updatedChip = findAll(tree, n => n.props?.className === 'kode-mem-ref-chip')[0]
  assert.match(visibleText(updatedChip), /部署总规标题/, 'refCacheVersion recomputes refMap after fetch')
  harness.dispatchDocEvent('keydown', { key: 'Escape', stopPropagation() {} })
  assert.equal(openerFocused, true, 'Escape on MemoryRefPreview restores focus to opener chip')

  // 4) P3-8: MemoryPendingMoreMenu keyboard ArrowDown/ArrowUp/Home/End navigation
  const focused = []
  const itemA = { focus() { focused.push('A'); harness.document.activeElement = itemA } }
  const itemB = { focus() { focused.push('B'); harness.document.activeElement = itemB } }
  const moreBtn = findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-more-trigger'))[0]
  moreBtn.props.onClick({ stopPropagation() {} })
  tree = harness.render()
  // Attach mock menuRef DOM node so menu keyboard navigation can query items
  const menuNode = findAll(tree, n => n.props?.className === 'kode-memory-more-menu')[0]
  menuNode.props.ref.current = { querySelectorAll: () => [itemA, itemB] }
  // Re-run effect with menuRef populated
  tree = harness.render()
  assert.equal(focused.at(-1), 'A', 'opening menu focuses first item')
  harness.dispatchDocEvent('keydown', { key: 'ArrowDown', preventDefault() {} })
  assert.equal(focused.at(-1), 'B')
  harness.dispatchDocEvent('keydown', { key: 'Home', preventDefault() {} })
  assert.equal(focused.at(-1), 'A')
  harness.dispatchDocEvent('keydown', { key: 'End', preventDefault() {} })
  assert.equal(focused.at(-1), 'B')

  // 5) P3-7: Copy timer cleared on unmount
  const idChip = findAll(tree, n => n.props?.className === 'kode-memory-id')[0]
  await idChip.props.onClick({ stopPropagation() {} })
  const activeTimersBeforeUnmount = harness.timers.size
  assert.ok(activeTimersBeforeUnmount >= 1)
  harness.unmount()
  assert.equal(harness.timers.size, 0, 'copy feedback timeout is cleared on unmount')
})

test('TopBar Scheme 1: defensive energy dedupe, auto_digest copy/icon, stable sort, and all-full summary capsule', () => {
  const harness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 0, active_facts: 3 },
      pending: [],
      energy_by_author: [
        { author: 'shared', energy: 15, max: 15, subject: { type: 'project', project_name: 'shared' } },
        { author: 'project:kode', energy: 15, max: 15, subject: { type: 'project', project_name: 'kode' } },
        { author: 'auto_digest:bot-a', energy: 14.0, max: 15, subject: { type: 'bot', bot_id: 'bot-a', bot_name: 'Alpha' } },
        { author: 'auto_digest', energy: 12.0, max: 15, subject: { type: 'auto_digest' } },
        { author: 'bot:alpha', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
        { author: 'legacy:alpha', energy: 9.5, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
        { author: 'bot:zeta', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'zeta', bot_name: 'Zeta' } },
        { author: 'bot:low', energy: 3.0, max: 15, subject: { type: 'bot', bot_id: 'low', bot_name: 'LowBot' } },
      ],
    },
  })

  // 1) memorySubjectLabel & MemorySubject recognize auto_digest cleanly
  assert.equal(harness.memorySubjectLabel({ type: 'auto_digest' }, 'auto_digest'), '自动总结')
  assert.equal(harness.memorySubjectLabel(null, 'auto_digest:bot-a'), '自动总结')
  const digestNode = expand(harness.MemorySubject({ subject: { type: 'auto_digest' }, scope: 'auto_digest', host: 'local' }))
  assert.equal(findAll(digestNode, n => String(n.props?.className ?? '').includes('kode-memory-subject-icon is-digest')).length, 1)
  assert.equal(findAll(digestNode, n => n.type === 'AgentAvatar').length, 0)
  assert.match(visibleText(digestNode), /自动总结/)

  // 2) Defensive canonical dedupe takes Math.min and sorts: deducted ascending, then bot > auto_digest > project > shared
  const merged = harness.normalizeEnergyAuthors([
    { author: 'shared', energy: 15, max: 15, subject: { type: 'project', project_name: 'shared' } },
    { author: 'project:kode', energy: 15, max: 15, subject: { type: 'project', project_name: 'kode' } },
    { author: 'auto_digest:bot-a', energy: 14.0, max: 15, subject: { type: 'bot', bot_id: 'bot-a' } },
    { author: 'auto_digest', energy: 12.0, max: 15, subject: { type: 'auto_digest' } },
    { author: 'bot:alpha', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
    { author: 'legacy:alpha', energy: 9.5, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
    { author: 'bot:zeta', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'zeta', bot_name: 'Zeta' } },
    { author: 'bot:low', energy: 3.0, max: 15, subject: { type: 'bot', bot_id: 'low', bot_name: 'LowBot' } },
  ], 15)
  assert.deepEqual(Array.from(merged, r => [r.key, r.energy, r.state]), [
    ['bot:low', 3.0, 'low'],
    ['bot:alpha', 9.5, 'deducted'],
    ['auto_digest', 12.0, 'deducted'],
    ['bot:zeta', 15.0, 'full'],
    ['project:kode', 15.0, 'full'],
    ['shared', 15.0, 'full'],
  ])

  // 3) Default inline strip exposes only <100% items + "+3 位满能 ▾"; clicking expands 4-col tray
  let tree = harness.render()
  const inline = findAll(tree, n => n.props?.className === 'kode-memory-energy-inline')[0]
  assert.deepEqual(findAll(inline, n => n.props?.className === 'kode-memory-energy-pill').map(n => n.props['data-key']), ['bot:low', 'bot:alpha', 'auto_digest'])
  const expandBtn = findAll(inline, n => String(n.props?.className ?? '').includes('kode-memory-energy-expand'))[0]
  assert.match(visibleText(expandBtn), /\+3 位满能/)
  expandBtn.props.onClick()
  tree = harness.render()
  const tray = findAll(tree, n => n.props?.className === 'kode-memory-energy-tray')
  assert.equal(tray.length, 1)
  assert.equal(findAll(tray[0], n => n.props?.className === 'kode-memory-energy-cell').length, 6)

  // 4) All-full energy collapses into 1 green summary capsule
  const allFullHarness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 0, active_facts: 1 },
      pending: [],
      energy_by_author: [
        { author: 'bot:a', energy: 15, max: 15, subject: { type: 'bot', bot_id: 'a', bot_name: 'A' } },
        { author: 'bot:b', energy: 15, max: 15, subject: { type: 'bot', bot_id: 'b', bot_name: 'B' } },
      ],
    },
  })
  const fullTree = allFullHarness.render()
  const fullInline = findAll(fullTree, n => n.props?.className === 'kode-memory-energy-inline')[0]
  assert.equal(findAll(fullInline, n => n.props?.className === 'kode-memory-energy-pill').length, 0)
  const greenPill = findAll(fullInline, n => String(n.props?.className ?? '').includes('is-all-full'))
  assert.equal(greenPill.length, 1)
  assert.match(visibleText(greenPill[0]), /全部 2 位满能/)
})

test('TopBar Scheme 1: energy-bar click filters pending & facts, keeps active full-energy chip exposed, prevents mis-batching, and clears empty state', async () => {
  const reviewedIds = []
  const summary = {
    max_energy: 15,
    stats: { pending: 3, active_facts: 2 },
    energy_by_author: [
      { author: 'bot:alpha', energy: 13.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
      { author: 'bot:beta', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'beta', bot_name: 'Beta' } },
      { author: 'auto_digest:alpha', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
      { author: 'bot:quiet', energy: 15.0, max: 15, subject: { type: 'bot', bot_id: 'quiet', bot_name: 'Quiet' } },
    ],
    pending: [
      { id: 'p-alpha', title: 'Alpha rule', kind: 'invariant', scope: 'project:kode', author: 'bot:alpha', subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' }, body: 'Rule A' },
      { id: 'p-beta', title: 'Beta rule', kind: 'recipe', scope: 'project:kode', author: 'bot:beta', subject: { type: 'bot', bot_id: 'beta', bot_name: 'Beta' }, body: 'Rule B' },
      { id: 'p-digest', title: 'Digest rule', kind: 'gotcha', scope: 'shared', author: 'auto_digest:alpha', body: 'Rule D' },
    ],
  }
  const factsPayload = {
    scopes: ['project:kode', 'shared'],
    scope_subjects: { 'project:kode': { type: 'project', project_name: 'kode' } },
    edges: [],
    facts: [
      { id: 'f-alpha', title: 'Stored Alpha', kind: 'invariant', scope: 'project:kode', author: 'bot:alpha', subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' }, body: 'Fact A' },
      { id: 'f-digest', title: 'Stored Digest', kind: 'gotcha', scope: 'shared', author: 'auto_digest:session-9', body: 'Fact D' },
    ],
  }

  const harness = createMemoryHarness({
    summary,
    fetchResponse: (_url, init) => {
      if (init?.body) {
        const parsed = JSON.parse(init.body)
        if (parsed.action === 'review') reviewedIds.push(parsed.id)
      }
      return summary
    },
  })

  // 1) Select all 3 items, then expand tray and click full-energy "Beta"
  let tree = harness.render()
  findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-select-all'))[0].props.onClick()
  tree = harness.render()
  assert.equal(harness.states.get(10).size, 3)

  findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-energy-expand'))[0].props.onClick()
  tree = harness.render()
  const betaCell = findAll(tree, n => n.props?.className === 'kode-memory-energy-cell' && n.props['data-key'] === 'bot:beta')[0]
  betaCell.props.onClick()
  tree = harness.render()

  // Beta stays exposed in the inline energy strip with active highlight even though it is 15/15 full!
  const inlinePills = findAll(findAll(tree, n => n.props?.className === 'kode-memory-energy-inline')[0], n => n.props?.className === 'kode-memory-energy-pill')
  const betaInline = inlinePills.find(n => n.props['data-key'] === 'bot:beta')
  assert.ok(betaInline, 'active full-energy subject remains exposed in inline strip')
  assert.equal(betaInline.props['data-active'], 'true')
  assert.equal(betaInline.props['aria-pressed'], true)

  // Only p-beta is visible; hidden selected IDs (p-alpha, p-digest) were pruned so batch approve only touches p-beta
  const cards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(cards.length, 1)
  assert.match(visibleText(cards[0]), /Beta rule/)
  const batchBar = findAll(tree, n => n.props?.className === 'kode-memory-batch-bar is-floating')[0]
  assert.match(visibleText(batchBar), /已选中 1 条/)
  const batchApproveBtn = findAll(batchBar, n => n.type === 'Button' && visibleText(n).includes('批量批准'))[0]
  await batchApproveBtn.props.onClick()
  assert.deepEqual(reviewedIds, ['p-beta'], 'batchReview must only approve visible filtered items')

  // 2) Filtering by Quiet (0 pending items) shows empty state + clear-filter button
  tree = harness.render()
  const quietCell = findAll(tree, n => n.props?.className === 'kode-memory-energy-cell' && n.props['data-key'] === 'bot:quiet')[0]
  quietCell.props.onClick()
  tree = harness.render()
  const emptyBox = findAll(tree, n => n.props?.className === 'kode-agent-row kode-memory-empty')[0]
  assert.match(visibleText(emptyBox), /当前筛选条件下暂无待审批记忆/)
  const clearBtn = findAll(emptyBox, n => n.type === 'Button' && visibleText(n) === '清除筛选')[0]
  clearBtn.props.onClick()
  tree = harness.render()
  assert.equal(findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card').length, 3)

  // 3) Facts tab: clicking auto_digest filters stored facts to f-digest only
  const factsHarness = createMemoryHarness({
    summary,
    stateOverrides: { 4: 'facts', 14: { host: 'local', value: factsPayload }, 19: 'list', 28: 'auto_digest' },
  })
  const fTree = factsHarness.render()
  const fCards = findAll(fTree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(fCards.length, 1)
  assert.match(visibleText(fCards[0]), /Stored Digest/)
  const filterChip = findAll(fTree, n => n.props?.className === 'kode-memory-filter-chip')[0]
  assert.match(visibleText(filterChip), /筛选：自动总结.*\(1\/2\)/)
})

test('P3-A/B/C/D: stable focus effects, keyboard guards, copy unmount race, same-bot avatar dedupe, and indented diff fence', async () => {
  // ── P3-A: MemoryPendingMoreMenu focus runs only on open change; outside activeElement ignored; ArrowUp at idx=-1 -> last; Tab closes ──
  const menuHarness = createMemoryHarness({ runEffects: true, trackEffectDeps: true })
  const focused = []
  let closed = 0
  const itemA = { focus() { focused.push('A'); menuHarness.document.activeElement = itemA } }
  const itemB = { focus() { focused.push('B'); menuHarness.document.activeElement = itemB } }
  const container = { contains: node => node === container || node === itemA || node === itemB, querySelectorAll: () => [itemA, itemB] }

  let tree = menuHarness.renderComponent(menuHarness.MemoryPendingMoreMenu, {
    id: 'm1', open: false, disabled: false, onToggle() {}, onClose: () => { closed++ }, onBlacklist() {},
  })
  // Transition open: false -> true, attach menuRef before effect via ref slot
  tree = menuHarness.renderComponent(menuHarness.MemoryPendingMoreMenu, {
    id: 'm1', open: true, disabled: false, onToggle() {}, onClose: () => { closed++ }, onBlacklist() {},
  })
  const menuNode = findAll(tree, n => n.props?.className === 'kode-memory-more-menu')[0]
  menuNode.props.ref.current = container
  // Re-open cleanly to observe first-open focus count
  menuHarness.renderComponent(menuHarness.MemoryPendingMoreMenu, {
    id: 'm1', open: false, disabled: false, onToggle() {}, onClose: () => { closed++ }, onBlacklist() {},
  })
  focused.length = 0
  menuHarness.renderComponent(menuHarness.MemoryPendingMoreMenu, {
    id: 'm1', open: true, disabled: false, onToggle() {}, onClose: () => { closed++ }, onBlacklist() {},
  })
  assert.deepEqual(focused, ['A'], 'opening menu focuses first item once')

  // Re-render with a brand-new onClose closure while still open: MUST NOT steal focus back to itemA!
  menuHarness.document.activeElement = itemB
  menuHarness.renderComponent(menuHarness.MemoryPendingMoreMenu, {
    id: 'm1', open: true, disabled: false, onToggle() {}, onClose: () => { closed += 10 }, onBlacklist() {},
  })
  assert.deepEqual(focused, ['A'], 'parent re-render with new onClose does not re-trigger focus')

  // ActiveElement outside menu -> ArrowDown/ArrowUp must be ignored
  menuHarness.document.activeElement = { outside: true }
  menuHarness.dispatchDocEvent('keydown', { key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(focused, ['A'])

  // ActiveElement is menu container itself (inMenu=true, idx=-1) -> ArrowUp lands on last item (B)
  menuHarness.document.activeElement = container
  menuHarness.dispatchDocEvent('keydown', { key: 'ArrowUp', preventDefault() {} })
  assert.equal(focused.at(-1), 'B', 'ArrowUp with idx === -1 focuses last menu item')

  // Tab closes menu immediately using latest onClose ref (+10)
  menuHarness.dispatchDocEvent('keydown', { key: 'Tab' })
  assert.equal(closed, 10, 'Tab closes menu via latest onCloseRef')

  // ── P3-A: MemoryRefPreview focuses close button only when preview.id changes ──
  const previewHarness = createMemoryHarness({ runEffects: true, trackEffectDeps: true })
  let closeFocusCount = 0
  const previewA = { id: 'ref-1', status: 'loading', fact: null }
  let pTree = previewHarness.renderComponent(previewHarness.MemoryRefPreview, { preview: previewA, host: 'local', onClose() {} })
  const closeBtn = findAll(pTree, n => n.props?.className === 'kode-memory-ref-preview-close')[0]
  closeBtn.props.ref.current = { focus() { closeFocusCount++ } }
  // Switch to ref-2 -> focuses once
  previewHarness.renderComponent(previewHarness.MemoryRefPreview, {
    preview: { id: 'ref-2', status: 'loading', fact: null }, host: 'local', onClose() {},
  })
  assert.equal(closeFocusCount, 1)
  // Same id ref-2 transitions loading -> ready with new onClose -> MUST NOT re-focus!
  previewHarness.renderComponent(previewHarness.MemoryRefPreview, {
    preview: { id: 'ref-2', status: 'ready', fact: { id: 'ref-2', title: 'T', body: 'B' } }, host: 'local', onClose() {},
  })
  assert.equal(closeFocusCount, 1, 'status update on same preview.id does not re-focus close button')

  // ── P3-B: Clipboard copy unmount race across MemoryCodeBlock, MemoryPendingMoreMenu, MemoryIdChip ──
  for (const [label, renderFn] of [
    ['MemoryCodeBlock', h => h.renderComponent(h.MemoryCodeBlock, { lang: 'sh', code: 'echo 1', lineCount: 1 })],
    ['MemoryPendingMoreMenu', h => h.renderComponent(h.MemoryPendingMoreMenu, { id: 'id-1', open: true, disabled: false, onToggle() {}, onClose() {}, onBlacklist() {} })],
    ['MemoryIdChip', h => h.renderComponent(h.MemoryIdChip, { id: '01ABCDEF123456789012345678' })],
  ]) {
    let resolveCopy
    const cpHarness = createMemoryHarness({
      runEffects: true,
      trackEffectDeps: true,
      clipboardWriteText: () => new Promise(r => { resolveCopy = r }),
    })
    const cpTree = renderFn(cpHarness)
    const btn = findAll(cpTree, n => n.type === 'button' && (
      n.props?.className === 'kode-mem-codeblock-btn'
      || n.props?.className === 'kode-memory-id'
      || n.props?.role === 'menuitem'
    ))[0]
    const copyPromise = btn.props.onClick({ stopPropagation() {} })
    cpHarness.unmount()
    resolveCopy()
    await copyPromise
    assert.equal(cpHarness.timers.size, 0, `${label}: unmount before clipboard resolves schedules no timer`)
  }

  // ── P3-C: Same bot author/scope omits duplicate author chip on pending & facts, keeps cross-scope avatar ──
  const botSubj = { type: 'bot', bot_id: 'helper', bot_name: 'Helper', bot_agent_type: 'claude' }
  const projSubj = { type: 'project', project_name: 'kode' }
  assert.equal(menuHarness.shouldShowAuthorChip(botSubj, botSubj, 'bot:helper', 'bot:helper'), false)
  assert.equal(menuHarness.shouldShowAuthorChip(projSubj, botSubj, 'project:kode', 'bot:helper'), true)
  const p3cHarness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 2, active_facts: 1 },
      energy_by_author: [],
      pending: [
        { id: 'same-bot', title: 'Bot own rule', kind: 'recipe', scope: 'bot:helper', scope_subject: botSubj, author: 'bot:helper', subject: botSubj, body: 'Own' },
        { id: 'cross-scope', title: 'Project rule', kind: 'recipe', scope: 'project:kode', scope_subject: projSubj, author: 'bot:helper', subject: botSubj, body: 'Proj' },
      ],
    },
  })
  const p3cTree = p3cHarness.render()
  const p3cCards = findAll(p3cTree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(findAll(p3cCards[0], n => n.props?.className === 'kode-memory-author-subject').length, 0, 'same-bot pending card omits duplicate author chip')
  assert.equal(findAll(p3cCards[1], n => n.props?.className === 'kode-memory-author-subject').length, 1, 'cross-scope pending card keeps proposer avatar chip')

  // ── P3-D: Structured Diff preserves fence indent on leading-indented fenced code block ──
  const diffTree = expand(menuHarness.MemorySupersedesDiff({
    oldText: '**How:**\n  ```bash\n  echo old\n  ```',
    newText: '**How:**\n  ```bash\n  echo new\n  ```',
    supersedesId: '01OLD',
    diffMode: 'split',
    onDiffModeChange() {},
  }))
  const diffCodeBlocks = findAll(diffTree, n => n.props?.className === 'kode-mem-codeblock')
  assert.equal(diffCodeBlocks.length, 2)
  const oldCode = visibleText(findAll(diffCodeBlocks[0], n => n.type === 'pre')[0])
  const newCode = visibleText(findAll(diffCodeBlocks[1], n => n.type === 'pre')[0])
  assert.equal(oldCode, 'echo old', 'indented fence in old diff side strips fence indent without leaking spaces')
  assert.equal(newCode, 'echo new', 'indented fence in new diff side strips fence indent without leaking spaces')
})

test('strict section parser recognizes only line-start canonical **Rule:**/**Why:**/**How:** and renders legacy text safely without guessing', () => {
  assert.doesNotMatch(memoryPageSrc, /splitInlineSectionLine/, 'compatibility inline splitter must be removed')

  const canonicalBody = [
    '**Rule:**',
    '修改 `styles.js` 后必须执行 `npm run build:client` 重新打包。',
    '',
    '**Why:**',
    '客户端加载带 hash 的编译产物，未构建会导致线上样式失步。',
    '',
    '**How:**',
    '1. 运行构建脚本并检查单测：',
    '```bash',
    'npm run build:client',
    'node --test test/memory-page-ui.test.js',
    '```',
    '2. 确认无 diff 报错后再提交。',
  ].join('\n')

  const legacyBody = '复核 PalmSec 问题时，以最新快照为依据。**Why:** 便于对照平台记录。\nReason: 历史格式不强行猜分段。\nHow to apply: 直接按原文安全 Markdown 展示。'

  const harness = createMemoryHarness({
    summary: {
      max_energy: 15,
      stats: { pending: 2, active_facts: 0 },
      energy_by_author: [],
      pending: [
        {
          id: 'canonical-1',
          title: '规范三段式卡片',
          kind: 'invariant',
          scope: 'project:kode',
          author: 'bot:helper',
          confidence: 0.94,
          created: '2026-12-28T03:30:00Z',
          body: canonicalBody,
        },
        {
          id: 'legacy-1',
          title: '历史非规范记忆',
          kind: 'gotcha',
          scope: 'project:palm-sec',
          author: 'bot:helper',
          confidence: 0.85,
          created: '2026-12-28T03:35:00Z',
          body: legacyBody,
        },
      ],
    },
  })

  // 1) Canonical **Rule:** / **Why:** / **How:** splits into 3 vertical rows with continuous <ol> numbering across code blocks
  const tree = harness.render()
  const cards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(cards.length, 2)
  const canonicalRows = findAll(cards[0], n => n.props?.className === 'kode-mem-section-row')
  assert.deepEqual(canonicalRows.map(r => r.props['data-section']), ['Rule', 'Why', 'How'])
  const howOl = findAll(canonicalRows[2], n => n.type === 'ol')
  assert.equal(howOl.length, 1)
  assert.equal(findAll(howOl[0], n => n.type === 'li').length, 2)
  assert.equal(findAll(howOl[0], n => n.props?.className === 'kode-mem-codeblock').length, 1)

  // 2) Legacy non-canonical memory renders verbatim through safe Markdown without forced section splitting or text loss
  assert.equal(findAll(cards[1], n => n.props?.className === 'kode-mem-section-row').length, 0)
  const legacyText = visibleText(findAll(cards[1], n => n.props?.className === 'kode-memory-body kode-mem-md-body')[0])
  assert.match(legacyText, /复核 PalmSec 问题时，以最新快照为依据。Why: 便于对照平台记录。/)
  assert.match(legacyText, /Reason: 历史格式不强行猜分段。/)
  assert.match(legacyText, /How to apply: 直接按原文安全 Markdown 展示。/)
  assert.ok(findAll(cards[1], n => n.type === 'strong' && visibleText(n) === 'Why:').length === 1)

  // 3) Non-canonical variants are never guessed into sections
  const nonCanonicalSamples = [
    '前提。**Why:** 句中不拆。',
    '前提；**How:** 句中不拆。',
    'Reason: 兼容标签不拆。',
    '**Reason:** 兼容标签不拆。',
    'How to apply: 兼容标签不拆。',
    '**How to apply:** 兼容标签不拆。',
    '**why:** 小写标签不拆。',
    '**Why**: 冒号在外不拆。',
    'Why: 纯文本标签不拆。',
    '  **Rule:** 缩进行首不拆。',
  ]
  for (const sample of nonCanonicalSamples) {
    const parsed = harness.parseMemorySections(sample)
    assert.equal(parsed.sections.length, 0, `must not guess section for: ${sample}`)
    assert.ok(parsed.preamble.length >= 1, `must preserve text for: ${sample}`)
  }

  // Inline **Why:** inside a canonical **Rule:** line stays inside Rule rather than splitting
  const inlineOnlyRule = harness.parseMemorySections('**Rule:** Use `foo`. **Why:** Keep literal.')
  assert.deepEqual(Array.from(inlineOnlyRule.sections, s => s.key), ['Rule'])
  assert.equal(inlineOnlyRule.sections[0].raw, 'Use `foo`. **Why:** Keep literal.')

  // 4) Inline editor preserves canonical body and submits it intact
  const editBtn = findAll(cards[0], n => n.type === 'Button' && visibleText(n) === '编辑')[0]
  editBtn.props.onClick()
  const editTree = harness.render()
  const textarea = findAll(editTree, n => n.type === 'textarea')[0]
  assert.equal(textarea.props.value, canonicalBody)
})

test('headless Chrome CSSOM (dark & light): compact Why pill (< 52px), non-wrapping meta labels, and ellipsized source session link', { skip: !CHROME_PATH }, async () => {
  const realCss = extractRealClientCss()
  const dir = await mkdtemp(join(tmpdir(), 'kode-memory-strict-card-'))
  try {
    const htmlPath = join(dir, 'strict-card.html')
    const fullSession = 'dsh-local/mobile-71ba816ac7f934e9599b7e8f4c12d9e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2'
    const shortTarget = 'mobile-71ba816ac7f934e9599b7e8f4c12d9e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2'
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-module-platform: #f4f6fa;
    --dsw-alias-settings-card-fill: #f8fafd;
    --dsw-alias-settings-card-stroke: rgba(15,23,42,.10);
    --dsw-alias-border-l1: rgba(15,23,42,.16);
    --dsw-alias-border-l2: rgba(15,23,42,.11);
    --dsw-alias-border-l3: rgba(15,23,42,.07);
    --dsw-alias-interactive-bg-hover: rgba(15,23,42,.06);
    --dsw-alias-label-primary: #111827;
    --dsw-alias-label-secondary: #4b5563;
    --dsw-alias-label-tertiary: #6b7280;
    --dsw-alias-state-business-primary: #2b6ec7;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 10px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #151820;
    --dsw-alias-bg-module-platform: #1d222d;
    --dsw-alias-settings-card-fill: #181c26;
    --dsw-alias-settings-card-stroke: rgba(255,255,255,.11);
    --dsw-alias-border-l1: rgba(255,255,255,.16);
    --dsw-alias-border-l2: rgba(255,255,255,.11);
    --dsw-alias-border-l3: rgba(255,255,255,.07);
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,.08);
    --dsw-alias-label-primary: #eef2f8;
    --dsw-alias-label-secondary: #b2bac8;
    --dsw-alias-label-tertiary: #848e9f;
    --dsw-alias-state-business-primary: #70b6ff;
  }
  ul.kode-agent-rows { list-style: none; margin: 0; padding: 0; }
</style>
<style>${realCss}</style>
</head>
<body>
<div id="mount" style="width:1140px;padding:16px"></div>
<pre id="out"></pre>
<script>
const mount = document.getElementById('mount')
function renderCard(containerWidth) {
  mount.style.width = containerWidth + 'px'
  mount.innerHTML = \`
    <div class="kode-settings-page kode-agent-settings kode-memory-page">
      <div class="kode-memory-list-frame">
        <ul class="kode-agent-rows kode-memory-grid">
          <li class="kode-agent-row kode-memory-card" data-pending="true" data-kind="invariant">
            <div class="kode-memory-card-stage">
              <strong class="kode-memory-title">规范三段式卡片与长来源会话链接测试</strong>
              <div class="kode-memory-body kode-mem-md-body">
                <div class="kode-mem-sections" role="list">
                  <div class="kode-mem-section-row" data-section="Rule" role="listitem">
                    <div class="kode-mem-section-rail"><span class="kode-mem-section-pill" data-key="Rule">Rule</span></div>
                    <div class="kode-mem-section-content"><p>只认行首规范 <code>**Rule:**</code> / <code>**Why:**</code> / <code>**How:**</code>。</p></div>
                  </div>
                  <div class="kode-mem-section-row" data-section="Why" role="listitem">
                    <div class="kode-mem-section-rail"><span class="kode-mem-section-pill" data-key="Why">Why</span></div>
                    <div class="kode-mem-section-content"><p>避免前端猜测分段逻辑与服务端规范格式产生分歧。</p></div>
                  </div>
                  <div class="kode-mem-section-row" data-section="How" role="listitem">
                    <div class="kode-mem-section-rail"><span class="kode-mem-section-pill" data-key="How">How</span></div>
                    <div class="kode-mem-section-content"><ol><li>按服务端规范输出三段式正文</li><li>历史纯文本直接走安全 Markdown 渲染</li></ol></div>
                  </div>
                </div>
              </div>
              <div class="kode-mem-sections is-meta kode-memory-sources" role="list">
                <div class="kode-mem-section-row kode-memory-rationale-row" data-section="meta" role="listitem">
                  <div class="kode-mem-section-rail"><span class="kode-mem-section-pill" data-key="meta">提议理由</span></div>
                  <div class="kode-mem-section-content"><p class="kode-memory-rationale-text">保持卡片胶囊紧凑并确保长会话 ID 优雅省略。</p></div>
                </div>
                <div class="kode-mem-section-row kode-memory-source-section-row" data-section="meta" role="listitem">
                  <div class="kode-mem-section-rail"><span class="kode-mem-section-pill" data-key="meta">来源会话</span></div>
                  <div class="kode-mem-section-content">
                    <div class="kode-memory-meta-row-main">
                      <button type="button" class="kode-memory-session-link" title="打开来源会话: ${fullSession}">↗ ${shortTarget}</button>
                      <button type="button" class="kode-memory-detail-toggle">溯源与依据 (1)</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </li>
        </ul>
      </div>
    </div>
  \`
}

function measure(theme, width) {
  if (theme === 'dark') document.body.setAttribute('data-ds-dark-theme', '1')
  else document.body.removeAttribute('data-ds-dark-theme')
  renderCard(width)
  const pill = key => {
    const el = mount.querySelector(\`.kode-mem-section-pill[data-key="\${key}"]\`)
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { width: r.width, height: r.height, left: r.left, minWidth: cs.minWidth }
  }
  const metaPills = Array.from(mount.querySelectorAll('.kode-mem-section-row[data-section="meta"]')).map(row => {
    const p = row.querySelector('.kode-mem-section-pill')
    const c = row.querySelector('.kode-mem-section-content')
    const pr = p.getBoundingClientRect()
    const cr = c.getBoundingClientRect()
    return { text: p.textContent, width: pr.width, height: pr.height, right: pr.right, contentLeft: cr.left }
  })
  const link = mount.querySelector('.kode-memory-session-link')
  const metaRow = mount.querySelector('.kode-memory-meta-row-main')
  const lr = link.getBoundingClientRect()
  const mr = metaRow.getBoundingClientRect()
  const lcs = getComputedStyle(link)
  return {
    rule: pill('Rule'),
    why: pill('Why'),
    how: pill('How'),
    metaPills,
    link: {
      width: lr.width,
      right: lr.right,
      rowRight: mr.right,
      scrollWidth: link.scrollWidth,
      clientWidth: link.clientWidth,
      display: lcs.display,
      minWidth: lcs.minWidth,
      overflowX: lcs.overflowX,
      textOverflow: lcs.textOverflow,
      whiteSpace: lcs.whiteSpace,
      title: link.title,
    },
  }
}

const result = {
  dark: measure('dark', 1140),
  light: measure('light', 1140),
  narrowDark: measure('dark', 360),
}
document.getElementById('out').textContent = JSON.stringify(result)
</script>
</body>
</html>`
    await writeFile(htmlPath, html, 'utf8')
    const dumped = execFileSync(CHROME_PATH, [
      ...headlessArgs,
      '--disable-gpu',
      '--no-sandbox',
      '--window-size=1280,900',
      '--dump-dom',
      `file://${htmlPath}`,
    ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome dumped CSSOM measurements')
    const data = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))

    for (const mode of ['dark', 'light']) {
      const m = data[mode]
      assert.ok(m.why.width > 20 && m.why.width < 52, `${mode}: Why pill width must be compact (< 52px), got ${m.why.width}px`)
      assert.ok(m.how.width > 20 && m.how.width < 52, `${mode}: How pill width must be compact (< 52px), got ${m.how.width}px`)
      assert.ok(m.rule.width > 24 && m.rule.width < 56, `${mode}: Rule pill width must be compact (< 56px), got ${m.rule.width}px`)
      assert.equal(m.why.minWidth, '0px', `${mode}: pill min-width must not be hard-coded`)

      for (const mp of m.metaPills) {
        assert.ok(mp.height <= 26, `${mode}: meta pill "${mp.text}" must stay single-line, got height ${mp.height}px`)
        assert.ok(mp.right <= mp.contentLeft + 1, `${mode}: meta pill "${mp.text}" must not overlap content`)
      }

      assert.ok(m.link.display === 'block' || m.link.display === 'inline-block', `${mode}: session link must be block/inline-block (not flex) so text-overflow:ellipsis applies, got ${m.link.display}`)
      assert.equal(m.link.minWidth, '0px')
      assert.equal(m.link.overflowX, 'hidden')
      assert.equal(m.link.textOverflow, 'ellipsis')
      assert.equal(m.link.whiteSpace, 'nowrap')
      assert.ok(m.link.scrollWidth > m.link.clientWidth, `${mode}: long session ID must overflow and show ellipsis (${m.link.scrollWidth} > ${m.link.clientWidth})`)
      assert.ok(m.link.right <= m.link.rowRight + 1, `${mode}: session link must not overflow parent flex row`)
      assert.match(m.link.title, new RegExp(shortTarget))
    }

    assert.ok(data.narrowDark.link.right <= data.narrowDark.link.rowRight + 1, 'narrow card: session link stays within container')
    assert.equal(data.narrowDark.link.textOverflow, 'ellipsis')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P3-4: batch_reject reason form clears automatically when energy filter or deselection reduces activeSelectedIds to 0', () => {
  const summary = {
    max_energy: 15,
    stats: { pending: 2, active_facts: 0 },
    energy_by_author: [
      { author: 'bot:alpha', energy: 12.0, max: 15, subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' } },
      { author: 'bot:beta', energy: 10.0, max: 15, subject: { type: 'bot', bot_id: 'beta', bot_name: 'Beta' } },
    ],
    pending: [
      { id: 'p-alpha', title: 'Alpha proposal', kind: 'invariant', scope: 'project:kode', author: 'bot:alpha', subject: { type: 'bot', bot_id: 'alpha', bot_name: 'Alpha' }, body: 'Rule A' },
      { id: 'p-beta', title: 'Beta proposal', kind: 'recipe', scope: 'project:kode', author: 'bot:beta', subject: { type: 'bot', bot_id: 'beta', bot_name: 'Beta' }, body: 'Rule B' },
    ],
  }

  const harness = createMemoryHarness({
    summary,
    runEffects: true,
    trackEffectDeps: true,
  })

  // 1) Select only p-alpha, open batch_reject reason form -> shows "批量拒绝 1 条提议的理由"
  let tree = harness.render()
  const firstCheck = findAll(tree, n => n.type === 'input' && n.props?.className === 'kode-memory-card-check')[0]
  firstCheck.props.onChange()
  tree = harness.render()
  const batchBar = findAll(tree, n => n.props?.className === 'kode-memory-batch-bar is-floating')[0]
  const batchRejectBtn = findAll(batchBar, n => n.type === 'Button' && visibleText(n).includes('批量拒绝'))[0]
  batchRejectBtn.props.onClick()
  tree = harness.render()

  let batchForm = findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-batch-reason'))
  assert.equal(batchForm.length, 1)
  assert.match(visibleText(batchForm[0]), /批量拒绝 1 条提议的理由/)

  // 2) Click energy filter for bot:beta (which has p-beta, NOT selected p-alpha) -> activeSelectedIds drops to 0!
  // The batch_reject form must vanish immediately and clear reasonTarget state (never leaving "批量拒绝 0 条提议")
  const betaPill = findAll(tree, n => n.props?.className === 'kode-memory-energy-pill' && n.props['data-key'] === 'bot:beta')[0]
  betaPill.props.onClick()
  tree = harness.render()
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-batch-reason')).length, 0)
  assert.doesNotMatch(visibleText(tree), /批量拒绝 0 条提议/)

  // Clear filter and select p-beta -> stale batch_reject form must NOT reappear because reasonTarget was cleared
  findAll(tree, n => n.props?.className === 'kode-memory-filter-clear')[0].props.onClick()
  tree = harness.render()
  findAll(tree, n => n.type === 'input' && n.props?.className === 'kode-memory-card-check')[1].props.onChange()
  tree = harness.render()
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-batch-reason')).length, 0)

  // 3) Re-open batch_reject form on p-beta, then uncheck p-beta -> batch_reject form also clears cleanly
  const batchBar2 = findAll(tree, n => n.props?.className === 'kode-memory-batch-bar is-floating')[0]
  findAll(batchBar2, n => n.type === 'Button' && visibleText(n).includes('批量拒绝'))[0].props.onClick()
  tree = harness.render()
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-batch-reason')).length, 1)
  findAll(tree, n => n.type === 'input' && n.props?.className === 'kode-memory-card-check')[1].props.onChange()
  tree = harness.render()
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-batch-reason')).length, 0)

  // 4) Single-item reject reasonTarget is unaffected when activeSelectedIds is 0
  const singleRejectBtn = findAll(tree, n => n.type === 'Button' && visibleText(n) === '拒绝')[0]
  singleRejectBtn.props.onClick()
  tree = harness.render()
  assert.equal(findAll(tree, n => n.props?.className === 'kode-memory-reason-form').length, 1)
})

test('MemorySources surfaces contradicts alert pill and clickable related/contradicts ref chips with preview & locate', async () => {
  assert.match(stylesSrc, /\.kode-mem-ref-chip\.is-contradicts\{[^}]*--dsw-alias-state-error-primary,var\(--kode-mem-amber\)/)
  assert.match(stylesSrc, /\.kode-memory-conflict-pill\{[^}]*--kode-mem-amber/)

  const factsPayload = {
    scopes: ['project:kode'],
    scope_subjects: { 'project:kode': { type: 'project', project_name: 'kode' } },
    edges: [],
    facts: [
      {
        id: '01CONFLICT0000000000000001',
        title: '缩放窗口时立即同步刷新终端缓冲区',
        kind: 'invariant',
        scope: 'project:kode',
        author: 'bot:alpha',
        created: '2026-12-20T08:00:00Z',
        body: '**Rule:**\n缩放时立即刷缓冲区。\n\n**Why:**\n保持帧同步。',
        health: { needs_review: false, expired: false, useful_count: 3, invalid_count: 0 },
      },
      {
        id: '01RELATED00000000000000002',
        title: '终端帧攒批 16ms 节流约定',
        kind: 'recipe',
        scope: 'project:kode',
        author: 'bot:alpha',
        created: '2026-12-21T08:00:00Z',
        body: '**Rule:**\n16ms 节流攒批。\n\n**Why:**\n降低渲染压力。',
        health: { needs_review: false, expired: false, useful_count: 1, invalid_count: 0 },
      },
    ],
  }

  const summary = {
    max_energy: 15,
    stats: { pending: 2, active_facts: 2 },
    energy_by_author: [],
    pending: [
      {
        id: '01PENDCONFLICT000000000001',
        title: '快速拖拽缩放期间延后终端缓冲区刷新',
        kind: 'invariant',
        scope: 'project:kode',
        author: 'bot:helper',
        confidence: 0.91,
        created: '2026-12-28T05:00:00Z',
        // No session/evidence/applies_to: relations alone must still render MemorySources & count in detailCount!
        contradicts: ['01CONFLICT0000000000000001'],
        related: ['01RELATED00000000000000002', '01CONFLICT0000000000000001'],
        body: '**Rule:**\n拖拽缩放时延后刷新。\n\n**Why:**\n避免主线程抖动。',
      },
      {
        id: '01PENDRELATED0000000000002',
        title: '仅含关联记忆的普通待审卡',
        kind: 'recipe',
        scope: 'project:kode',
        author: 'bot:helper',
        confidence: 0.86,
        created: '2026-12-28T05:05:00Z',
        session: 'dsh-local/session-rel',
        related: ['01RELATED00000000000000002'],
        body: '**Rule:**\n复用节流计时器。\n\n**Why:**\n统一调度。',
      },
    ],
  }

  const harness = createMemoryHarness({
    summary,
    runEffects: true,
    fetchResponse: url => (url.includes('view=facts') ? factsPayload : url.includes('view=') ? {} : summary),
  })

  // 1) Collapsed state: conflict card shows restrained visible conflict pill + detailCount (1 contradicts + 1 deduplicated related = 2)
  let tree = harness.render()
  let cards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  assert.equal(cards.length, 2)

  const conflictPillsCard0 = findAll(cards[0], n => n.props?.className === 'kode-memory-conflict-pill')
  assert.equal(conflictPillsCard0.length, 1, 'card with contradicts renders visible warning pill in summary row')
  assert.match(visibleText(conflictPillsCard0[0]), /冲突 \(1\)/)
  const toggleCard0 = findAll(cards[0], n => n.props?.className === 'kode-memory-detail-toggle')[0]
  assert.equal(visibleText(toggleCard0), '溯源与依据 (2)')

  // Card 1 has only session + 1 related (no contradicts): no conflict pill, detailCount = 2
  assert.equal(findAll(cards[1], n => n.props?.className === 'kode-memory-conflict-pill').length, 0)
  const toggleCard1 = findAll(cards[1], n => n.props?.className === 'kode-memory-detail-toggle')[0]
  assert.equal(visibleText(toggleCard1), '溯源与依据 (2)')

  // 2) Clicking conflict pill expands detail box revealing 冲突记忆 (is-contradicts) and 关联记忆 chips
  conflictPillsCard0[0].props.onClick()
  tree = harness.render()
  cards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  const detailBox = findAll(cards[0], n => n.props?.className === 'kode-memory-detail-box')[0]
  assert.ok(detailBox, 'clicking conflict pill opens detail box')
  assert.match(visibleText(detailBox), /冲突记忆/)
  assert.match(visibleText(detailBox), /关联记忆/)

  const conflictChips = findAll(detailBox, n => n.props?.className === 'kode-mem-ref-chip is-contradicts')
  const relatedChips = findAll(detailBox, n => n.props?.className === 'kode-mem-ref-chip' && n.props?.['data-relation'] === 'related')
  assert.equal(conflictChips.length, 1)
  assert.equal(conflictChips[0].props['data-ref-id'], '01CONFLICT0000000000000001')
  assert.equal(conflictChips[0].props['data-relation'], 'contradicts')
  assert.equal(relatedChips.length, 1, 'duplicate ID already in contradicts is not repeated in related')
  assert.equal(relatedChips[0].props['data-ref-id'], '01RELATED00000000000000002')

  // 3) Clicking the conflict chip fetches facts, resolves both chips' titles from refMap, and opens floating preview
  await conflictChips[0].props.onClick({ stopPropagation() {} })
  tree = harness.render()
  const preview = findAll(tree, n => n.props?.className === 'kode-memory-ref-preview')[0]
  assert.ok(preview, 'clicking contradicts chip opens MemoryRefPreview')
  assert.match(visibleText(preview), /缩放窗口时立即同步刷新终端缓冲区/)

  const updatedCards = findAll(tree, n => n.type === 'li' && n.props?.className === 'kode-agent-row kode-memory-card')
  const updatedConflictChip = findAll(updatedCards[0], n => n.props?.className === 'kode-mem-ref-chip is-contradicts')[0]
  const updatedRelatedChip = findAll(updatedCards[0], n => n.props?.className === 'kode-mem-ref-chip' && n.props?.['data-relation'] === 'related')[0]
  assert.match(visibleText(updatedConflictChip), /缩放窗口时立即同步刷新终端缓冲区/)
  assert.match(visibleText(updatedRelatedChip), /终端帧攒批 16ms 节流约定/)

  // 4) Clicking "在已入库中查看" inside the preview locates and highlights the conflicting fact in the facts list
  const openInFactsBtn = findAll(preview, n => n.type === 'Button' && visibleText(n) === '在已入库中查看')[0]
  openInFactsBtn.props.onClick()
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 0))
  harness.render()
  tree = harness.render()
  const factCards = findAll(tree, n => n.type === 'li' && n.props?.['data-fact'] === 'true')
  assert.equal(factCards[0].props['data-highlighted'], 'true', 'conflicting target fact is highlighted in facts tab')
})

test('parseMemorySections enforces strict monotonic Rule -> Why -> How order without scrambling on duplicate or out-of-order headings', () => {
  const harness = createMemoryHarness()

  // 1) Duplicate **Rule:** or **Why:** or **How:** stays verbatim inside the active section
  const dupRule = harness.parseMemorySections('**Rule:**\nPrimary rule.\n**Rule:**\nNested literal rule.\n\n**Why:**\nReason.')
  assert.deepEqual(Array.from(dupRule.sections, s => s.key), ['Rule', 'Why'])
  assert.equal(dupRule.sections[0].raw.trim(), 'Primary rule.\n**Rule:**\nNested literal rule.')
  assert.equal(dupRule.sections[1].raw, 'Reason.')

  // 2) Backwards **Rule:** inside **Why:** or **Why:** after **How:** never creates out-of-order section pills
  const backwards = harness.parseMemorySections([
    '**Rule:**',
    'Main rule.',
    '**Why:**',
    'Primary reason.',
    '**Rule:**',
    'Repeated rule heading inside Why.',
    '**How:**',
    '1. First step.',
    '**Why:**',
    'Out-of-order Why after How.',
    '**How:**',
    'Duplicate How after How.',
  ].join('\n'))
  assert.deepEqual(Array.from(backwards.sections, s => s.key), ['Rule', 'Why', 'How'])
  assert.match(backwards.sections[1].raw, /Primary reason\.\n\*\*Rule:\*\*\nRepeated rule heading inside Why\./)
  assert.match(backwards.sections[2].raw, /1\. First step\.\n\*\*Why:\*\*\nOut-of-order Why after How\.\n\*\*How:\*\*\nDuplicate How after How\./)

  // 3) Valid monotonic subsets (Rule -> How without Why) continue to split cleanly
  const ruleHow = harness.parseMemorySections('**Rule:**\nDirect rule.\n\n**How:**\n1. Apply.')
  assert.deepEqual(Array.from(ruleHow.sections, s => s.key), ['Rule', 'How'])
})
