import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const stylesSrc = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const graphStylesSrc = readFileSync(new URL('../src/agent-client/memory-graph-styles.js', import.meta.url), 'utf8')
const memoryPageSrc = readFileSync(new URL('../src/agent-client/memory-page.js', import.meta.url), 'utf8')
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

function createMemoryHarness({ summary, hosts = [{ id: 'local', name: '此计算机' }], stateOverrides = {}, openSession } = {}) {
  const states = new Map()
  let stateCursor = 0
  let refCursor = 0
  const refs = []
  const apiCalls = []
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
    sidebarIconSize: 16,
    navIcon: (size, ...paths) => h('svg', { width: size, height: size }, ...paths),
    transport: { current: 'local' },
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    document: { hidden: false, addEventListener() {} },
    URLSearchParams,
    setInterval: () => 0,
    clearInterval() {},
    fetchHost: async (url, init, host) => {
      apiCalls.push({ url, init, host })
      return { ok: true, status: 200, json: async () => ({}) }
    },
    parseHostJson: async res => res.json(),
    useProjectHosts: () => ({ data: { hosts }, loaded: true }),
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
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
    `${botProfileSlice}\n${memoryGraphModelSrc}\n${memoryGraphSrc}\n${memoryAuditSrc}\n${memoryPageSrc}\nthis.exports = { KodeMemoryPage, MemoryGraph, MemorySources, publishMemory };`,
    scope,
  )
  if (summary) scope.exports.publishMemory({ data: summary, error: '', recoveryNeeded: false, loaded: true })
  return {
    apiCalls,
    states,
    MemorySources: scope.exports.MemorySources,
    MemoryGraph: scope.exports.MemoryGraph,
    render() {
      stateCursor = 0
      refCursor = 0
      return expand(scope.exports.KodeMemoryPage({ slots: {}, openSession }))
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

  // Telemetry strip with KPI cluster and low-energy warning pill
  const telemetry = findAll(tree, n => n.props?.className === 'kode-memory-telemetry')
  assert.equal(telemetry.length, 1)
  assert.match(visibleText(telemetry[0]), /已入库 12/)
  assert.match(visibleText(telemetry[0]), /能量上限 15/)
  const energyPills = findAll(telemetry[0], n => n.props?.className === 'kode-memory-energy-pill')
  assert.equal(energyPills.length, 2)
  assert.equal(energyPills[0].props['data-low'], undefined)
  assert.equal(energyPills[1].props['data-low'], 'true')

  // Toolbar select-all control on pending tab
  const selectAllBtn = findAll(tree, n => String(n.props?.className ?? '').includes('kode-memory-select-all'))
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
  const modeSwitch = findAll(listTree, n => n.props?.className === 'kode-memory-modes')
  assert.equal(modeSwitch.length, 1)
  const telemetry = findAll(listTree, n => n.props?.className === 'kode-memory-telemetry')[0]
  assert.match(visibleText(telemetry), /已入库 2/)
  assert.match(visibleText(telemetry), /待复核 1/)
  assert.match(visibleText(telemetry), /累计命中 21/)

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
        <div class="kode-settings-brand-meta"><h2>共享记忆</h2><p class="kode-memory-subtitle">跨伙伴提炼工程经验与避坑准则</p></div>
        <div class="kode-memory-brand-controls"><button type="button">刷新</button></div>
      </header>
      <div class="kode-settings-layout">
        <div class="kode-memory-toolbar">
          <nav class="kode-settings-nav">
            <button type="button" \${!isFacts ? 'aria-current="page"' : ''}>待审批</button>
            <button type="button" \${isFacts ? 'aria-current="page"' : ''}>已入库</button>
          </nav>
          <div class="kode-memory-header-actions"></div>
        </div>
        <section id="\${sectionId}" class="kode-settings-section">
          <div class="kode-memory-telemetry"><div class="kode-memory-kpi-cluster"><span class="kode-memory-kpi">已入库 <strong>12</strong></span></div></div>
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
    const cards = Array.from(main.querySelectorAll('.kode-memory-grid > .kode-memory-card')).slice(0, 2).map(el => {
      const r = el.getBoundingClientRect()
      return { width: r.width, left: r.left }
    })
    byState[state] = {
      width: rect.width,
      left: rect.left,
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
    BotSegmentedChoice: 'BotSegmentedChoice',
    BOT_MEMORY_MODES: [{ value: null }, { value: true }, { value: false }],
  }
  const render = vm.runInNewContext(memoryPageSrc.slice(memoryPageSrc.indexOf('  function DigestSettings('), memoryPageSrc.indexOf('  function KodeMemoryPage(')) +
    '\nDigestSettings', scope)
  const inline = render({ memoryDisabled: true })
  assert.match(visibleText(inline), /开启共享记忆后生效/)
  assert.equal(findAll(inline, node => node.type === 'FastSwitch').length, 2)
  assert.equal(findAll(inline, node => node.type === 'button').length, 4)
  const [quota, language] = findAll(inline, node => node.type === 'select')
  assert.equal(language.props.value, '')
  assert.ok(language.props.disabled)
  assert.ok(language.children.some(option => option.props.value === 'ja'))
  assert.ok(quota.props.disabled)
  assert.deepEqual(Array.from(quota.children, node => node.props.value), Array.from({ length: 50 }, (_, index) => index + 1))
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
  assert.match(quota.props.className, /kode-digest-select/)
  assert.equal(quota.props['aria-label'], '滚动 24 小时配额')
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
  assert.ok(findAll(off, node => node.type === 'select')[0].props.disabled)
})
