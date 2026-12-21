import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { IslandHistory, IslandRawDetails, islandDailyValues, islandDetailGroups, islandHistoryStart } from '../packages/chat/usage-island-history.js'

const end = new Date(2026, 0, 2, 12).getTime()
const start = islandHistoryStart(end)
const rows = [
  { backend: 'codex', model: 'shared', source: 'local', total_tokens: 10, requests: 2 },
  { backend: 'codex', model: 'shared', source: 'ssh', total_tokens: 30, requests: 3 },
  { backend: 'claude', model: 'other', source: 'ssh', total_tokens: 60, requests: 4 },
]
const snapshot = { timeline: [{ date: '2026-01-01', rows }], daily: [{ date: '2026-01-01', total_tokens: 100 }] }

test('history includes empty days across the year boundary and applies the current multi-select dimension', () => {
  const total = islandDailyValues(snapshot, start, 'source', null)
  assert.equal(total.length, 84)
  assert.deepEqual(total.at(-1), { date: '2026-01-02', tokens: 0 })
  assert.deepEqual(total.at(-2), { date: '2026-01-01', tokens: 100 })
  for (const [dimension, selected, expected] of [
    ['backend', ['codex'], 40], ['model', ['shared'], 40], ['source', ['ssh'], 90],
    ['backend', ['codex', 'claude'], 100], ['source', [], 0],
  ]) {
    const days = islandDailyValues(snapshot, start, dimension, selected)
    assert.equal(days.at(-2).tokens, expected)
    assert.equal(islandDetailGroups(rows, dimension, selected).total, expected)
  }
})

test('use daily attribution from older hosts only when it covers the whole filtered day', () => {
  const partial = { daily: [{date: '2026-01-01', total_tokens: 100, by_backend: {codex: 40, claude: 60}}],
    timeline: [{date: '2026-01-01', rows: rows.slice(0, 1)}] }
  assert.equal(islandDailyValues(partial, start, 'backend', ['codex']).at(-2).tokens, 40)
  assert.equal(islandDailyValues(partial, start, 'source', ['local']), null)
  assert.equal(islandDailyValues(partial, start, 'model', null).at(-2).tokens, 100)
  delete partial.daily[0].by_backend.codex
  assert.equal(islandDailyValues(partial, start, 'backend', ['codex']), null)
})

test('backend headers count distinct models across devices and preserve raw per-device requests and shares', () => {
  const { groups, total } = islandDetailGroups(rows, 'source', ['ssh', 'local'])
  assert.deepEqual(groups.map(g => [g.backend, g.tokens/total, g.models.size, g.requests]),
    [['claude', 0.6, 1, 4], ['codex', 0.4, 1, 5]])
  assert.deepEqual(groups[1].rows.map(r => [r.source, r.requests, r.total_tokens/groups[1].tokens]),
    [['ssh', 3, 0.75], ['local', 2, 0.25]])
})

test('month and all render one selected-range dot matrix without a second rolling-history read', () => {
  for (const period of ['month', 'all']) {
    let reads = 0
    const effects = []
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      Fragment: 'fragment',
      useState: initial => [initial, () => {}],
      useMemo: callback => callback(),
      useEffect: callback => effects.push(callback),
    }
    const timeline = [{ key: '2026-11', total: 40 }, { key: '2026-12', total: 0 }]
    const tree = IslandHistory({ react, desktopRead: async () => { reads++; return snapshot }, end: null,
      dimension: 'backend', selected: null, refresh: 0, format: String, active: true, period, timeline,
      viewMax: 40, exact: String, chartTime: String })
    for (const effect of effects) effect()
    assert.equal(reads, 0)
    assert.equal(tree.props.open, true)
    assert.equal(tree.props['data-period'], period)
    const findAll = (node, predicate, found = []) => {
      if (!node || typeof node !== 'object') return found
      if (predicate(node)) found.push(node)
      for (const child of node.children ?? []) findAll(child, predicate, found)
      return found
    }
    const matrix = findAll(tree, node => node.props.className === 'kode-token-period-days')[0]
    assert.ok(matrix)
    assert.equal(matrix.props['data-period'], period)
    const dots = findAll(matrix, node => node.type === 'span' && node.props.role === 'img')
    assert.deepEqual(dots.map(dot => dot.props['data-level']), [4, 0])
    assert.match(dots[0].props['aria-label'], /2026-11 · 40 tokens/)
    assert.equal(findAll(tree, node => node.props.className === 'kode-token-history-charts').length, 0)
  }
})

test('islandDetailGroups and IslandRawDetails accumulate and display cost_usd alongside tokens', () => {
  const pricedRows = [
    { backend: 'codex', model: 'gpt-5', source: 'local', total_tokens: 1000, requests: 2, cost_usd: 1.25 },
    { backend: 'codex', model: 'gpt-5', source: 'ssh', total_tokens: 3000, requests: 3, cost_usd: 3.75 },
    { backend: 'claude', model: 'opus', source: 'local', total_tokens: 2000, requests: 1, cost_usd: 0.004 },
  ]
  const result = islandDetailGroups(pricedRows, 'backend', null)
  assert.equal(result.totalCost, 5.004)
  assert.equal(result.groups[0].backend, 'codex')
  assert.equal(result.groups[0].cost_usd, 5)
  assert.equal(result.groups[1].cost_usd, 0.004)
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: () => [true, () => {}],
    useMemo: fn => fn(),
  }
  const tree = IslandRawDetails({ react, snapshot: { rows: pricedRows }, dimension: 'backend', selected: null, format: String, backendNames: { codex: 'Codex', claude: 'Claude' } })
  const text = JSON.stringify(tree)
  assert.match(text, /费用/)
  assert.match(text, /\$5\.00/)
  assert.match(text, /<\$0\.01/)
  assert.match(text, /"data-icon":"group"/, 'group mode toggle renders unified linear group SVG icon')
})

test('usage-island quota CLI filter, agy/antigravity normalization, cost formatting and notch readout modes work end-to-end', () => {
  const islandSource = readFileSync(new URL('../packages/chat/usage-island.js', import.meta.url), 'utf8')
  const slice = islandSource.slice(islandSource.indexOf('const USAGE_USD ='), islandSource.indexOf('const usagePalette ='))
  const scope = {}
  vm.runInNewContext(slice + '\nObject.assign(globalThis, { formatUsageCost, formatUsageCostExact, canonicalQuotaKey, isQuotaBackendVisible, toggleQuotaBackendPatch })', scope)
  assert.equal(scope.formatUsageCost(0), '$0.00')
  assert.equal(scope.formatUsageCost(0.003), '<$0.01')
  assert.equal(scope.formatUsageCost(12.345), '$12.35')
  assert.equal(scope.formatUsageCost(1500), '$1.5K')
  assert.equal(scope.formatUsageCostExact(0.0034), '$0.0034')
  assert.equal(scope.canonicalQuotaKey('agy'), 'antigravity')
  assert.equal(scope.isQuotaBackendVisible('agy', { quotaMode: 'auto' }), true)
  assert.equal(scope.isQuotaBackendVisible('agy', { quotaMode: 'custom', autoIncludeNew: true, excluded: ['antigravity'] }), false)
  assert.equal(scope.isQuotaBackendVisible('codex', { quotaMode: 'custom', autoIncludeNew: false, included: ['claude'] }), false)
  assert.equal(scope.isQuotaBackendVisible('claude', { quotaMode: 'custom', autoIncludeNew: false, included: ['claude'] }), true)
  // Clicking an item in auto mode switches into custom + autoIncludeNew:true with that item excluded
  assert.deepEqual(JSON.parse(JSON.stringify(scope.toggleQuotaBackendPatch({ quotaMode: 'auto' }, 'cursor', ['claude', 'cursor', 'codex']))), {
    quotaMode: 'custom',
    autoIncludeNew: true,
    excluded: ['cursor'],
    included: ['claude', 'codex'],
  })
  assert.match(islandSource, /renderIslandIcon\(h,\s*'gear'\)[\s\S]*显示项/, 'expanded quota section provides quick CLI visibility filter with unified linear gear SVG')
  assert.doesNotMatch(islandSource, /[⚙✎ⓘ]/, 'usage-island drops legacy Unicode glyphs ⚙ / ✎ / ⓘ')
  assert.match(islandSource, /tokenMetric === 'cost'/, 'notch supports cost-only wing readout')
  assert.match(islandSource, /tokenMetric === 'tokens_cost'/, 'notch supports tokens + cost wing readout')
  assert.match(islandSource, /tokenMetric === 'none'/, 'notch supports halo-only mode')
})
