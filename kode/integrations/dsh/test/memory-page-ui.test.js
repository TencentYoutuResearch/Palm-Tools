import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const stylesSrc = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const graphStylesSrc = readFileSync(new URL('../src/agent-client/memory-graph-styles.js', import.meta.url), 'utf8')
const memoryPageSrc = readFileSync(new URL('../src/agent-client/memory-page.js', import.meta.url), 'utf8')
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
    `${botProfileSlice}\n${memoryGraphModelSrc}\n${memoryGraphSrc}\n${memoryPageSrc}\nthis.exports = { KodeMemoryPage, MemoryGraph, MemorySources, publishMemory };`,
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

test('memory page strictly reuses 960px default and 1140px facts width system with responsive collapse', () => {
  assert.match(stylesSrc, /\.kode-settings-main \.kode-settings-page\{max-width:960px;margin:0 auto;padding-bottom:0\}/)
  assert.match(graphStylesSrc, /\.kode-settings-main \.kode-memory-page:has\(#kode-memory-facts\)\{max-width:1140px\}/)
  // No competing max-width rule on .kode-memory-page outside :has(#kode-memory-facts)
  assert.doesNotMatch(stylesSrc, /\.kode-memory-page\{[^}]*max-width:/)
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
    stateOverrides: { 9: new Set(['prop-1']) }, // selectedIds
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

  // 1) Facts list mode (tab index 4 = 'facts', facts index 13 = { host:'local', value:factsPayload }, display index 18 = 'list')
  const listHarness = createMemoryHarness({
    summary,
    stateOverrides: { 4: 'facts', 13: { host: 'local', value: factsPayload }, 18: 'list' },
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
    stateOverrides: { 4: 'facts', 13: { host: 'local', value: factsPayload }, 18: 'graph', 19: 'f1' },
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
