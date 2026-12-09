import test from 'node:test'
import assert from 'node:assert/strict'
import { IslandHistory, islandDailyValues, islandDetailGroups, islandHistoryStart } from '../packages/chat/usage-island-history.js'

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
