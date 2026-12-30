import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'

const source = readFileSync(new URL('../src/agent-client/memory-graph-model.js', import.meta.url), 'utf8')
const model = runInThisContext(`(() => { ${source}\n return memoryGraphModel })()`)

test('nodes preserve visible order and identity and use short, plain-text labels', () => {
  const first = Object.freeze({ id: 'b', title: '  Release  ', body: 'body', kind: 'recipe' })
  const facts = Object.freeze([
    first,
    { id: 'c', title: ' ', body: '\n> ## **Read** [the `build_log`](file.md)\r\nnext line' },
    { id: 'a', snippet: '- [x] _Done_' },
    { id: 'd', body: '🪐'.repeat(50) },
    { id: 'e' },
    null, { id: '' }, { id: 'b', title: 'duplicate' },
  ])
  const { nodes, edges, byId } = model(facts)
  assert.equal(nodes.length, 5)
  assert.deepEqual(nodes.map(n => n.label), ['Release', 'Read the build_log', 'Done', '🪐'.repeat(31) + '…', 'e'])
  assert.equal(nodes[0].kind, 'recipe')
  assert.equal(nodes[0].fact, first)
  nodes.forEach((node, index) => {
    assert.equal(node.index, index)
    assert.equal(byId.get(node.id), node)
  })
  assert.deepEqual(edges, [])
  assert.deepEqual(model([]), { nodes: [], edges: [], byId: new Map() })
})

test('authoritative edges replace older metadata, including an explicitly empty array', () => {
  const facts = [{ id: 'a', related: ['b'] }, { id: 'b', supersedes: 'a' }, { id: 'c' }]
  assert.deepEqual(model(facts, []).edges, [])
  assert.deepEqual(model(facts, [
    { source: 'c', target: 'a', kind: 'related' },
    { source: 'a', target: 'c', kind: 'related' },
    { source: 'b', target: 'a', kind: 'contradicts' },
    { source: 'a', target: 'b', kind: 'contradicts' },
    { source: 'c', target: 'b', kind: 'supersedes' },
    { source: 'c', target: 'b', kind: 'supersedes' },
    { source: 'b', target: 'c', kind: 'supersedes' },
    { source: 'a', target: 'a', kind: 'related' },
    { source: 'c', target: 'hidden', kind: 'supersedes' },
    { source: 'a', target: 'b', kind: 'invented' },
    null,
  ]).edges, [
    { source: 0, target: 2, kind: 'related' },
    { source: 0, target: 1, kind: 'contradicts' },
    { source: 2, target: 1, kind: 'supersedes' },
    { source: 1, target: 2, kind: 'supersedes' },
  ])
})

test('legacy relation summaries respect incoming replacement direction and only link visible peers', () => {
  const { edges, byId } = model([
    { id: 'old', relations: [{ id: 'new', kind: 'supersedes', direction: 'incoming' }], related: ['third', 'hidden'] },
    { id: 'new', supersedes: 'old', contradicts: ['third', 'new'], relations: [
      { id: 'old', kind: 'supersedes', direction: 'outgoing' },
      { id: 'hidden', kind: 'contradicts', direction: 'symmetric' },
    ] },
    { id: 'third', relations: [{ id: 'old', kind: 'related', direction: 'symmetric' }], supersedes: 'new' },
  ])
  assert.equal(byId.has('hidden'), false)
  assert.deepEqual(edges, [
    { source: 1, target: 0, kind: 'supersedes' },
    { source: 0, target: 2, kind: 'related' },
    { source: 1, target: 2, kind: 'contradicts' },
    { source: 2, target: 1, kind: 'supersedes' },
  ])
})

test('tag links require the same known scope, merge shared tags and yield to explicit relations', () => {
  const facts = ['project:a', 'bot:a', 'shared', 'project:a', 'project:a', null, undefined, 'project:b']
    .map((scope, i) => ({ id: String(i), scope, tags: Object.freeze(['test', ' UI ', 'UI', '', null, String(i)]) }))
  const { edges } = model(facts, [
    { source: '4', target: '0', kind: 'supersedes' },
    { source: '2', target: '3', kind: 'related' },
  ])
  assert.deepEqual(edges, [
    { source: 4, target: 0, kind: 'supersedes' },
    { source: 2, target: 3, kind: 'related' },
    { source: 0, target: 3, kind: 'tag', tags: ['UI', 'test'] },
    { source: 3, target: 4, kind: 'tag', tags: ['UI', 'test'] },
  ])
})

test('generic tags never form a clique or suppress a smaller group in another scope', () => {
  const facts = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i), scope: i < 2 ? 'shared' : 'project:x', tags: ['generic'],
  }))
  assert.deepEqual(model(facts, []).edges, [{ source: 0, target: 1, kind: 'tag', tags: ['generic'] }])
})

test('tag links are deterministic and capped at both ends, with stronger overlaps preferred', () => {
  const facts = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), scope: 'shared', tags: i % 6 === 0 ? ['group', 'rare'] : ['group'],
  }))
  const { edges } = model(facts, [])
  assert.deepEqual(edges, model(facts, []).edges)
  assert.deepEqual(edges[0], { source: 0, target: 6, kind: 'tag', tags: ['group', 'rare'] })
  for (const i of facts.keys()) {
    const degree = edges.filter(e => e.source === i || e.target === i).length
    assert.ok(degree > 0 && degree <= 4)
  }
})

test('graph accepts either recall field and treats missing or invalid counts as cold', () => {
  const facts = [{}, { recall_count: 'oops' }, { recallCount: -1 }, { recallCount: '35' },
    { recall_count: 0, recallCount: 70 }, { recall_count: 64 }]
  const graph = model(facts.map((fact, i) => ({ ...fact, id: String(i) })))
  assert.deepEqual(graph.nodes.map(node => node.recallCount), [0, 0, 0, 35, 0, 64])
})
