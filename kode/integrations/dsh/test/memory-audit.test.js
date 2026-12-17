import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'

const source = readFileSync(new URL('../src/agent-client/memory-audit.js', import.meta.url), 'utf8')
const { memoryAudit, sameAuditFact, readAuditPage } = runInThisContext('(() => {' + source + '\nreturn { memoryAudit, sameAuditFact, readAuditPage } })()')
const fact = (id, body, scope = 'project:a') => ({ id, body, scope })
const text = '发布之前请运行所有单元测试，确保没有失败后再打包应用程序。'

test('full bodies only, preserving scope, case and whitespace', () => {
  const facts = [fact('a', 'Run'), fact('b', 'Run'), fact('c', 'run'), fact('d', 'Run', 'bot:b'),
    { id: 'e', scope: 'project:a', snippet: 'Run' }, fact('f', ' Run'), { ...fact('g', 'Run'), deprecated: true }]
  const { issues, scanned } = memoryAudit({ facts: Object.freeze(facts) })
  assert.equal(scanned, 6)
  assert.deepEqual(issues.map(i => i.facts.map(f => f.id)), [['a', 'b']])
})

test('contradiction takes precedence over Chinese near match and requires visible endpoints', () => {
  const facts = [fact('a', text), fact('b', text.replace('所有', '全部'))]
  assert.equal(memoryAudit({ facts }).issues[0].type, 'similar')
  const edges = ['b', 'missing', 'b'].map(target => ({ kind: 'contradicts', source: 'a', target }))
  assert.deepEqual(memoryAudit({ facts, edges }).issues.map(i => i.type), ['conflict'])
  facts[1].scope = 'bot:c'
  assert.equal(memoryAudit({ facts, edges }).issues.length, 0)
})

test('review and inactivity need evidence, missing counters do not mean zero', () => {
  const old = { created: '2020-01-01', scope: 'shared' }
  const facts = [{ ...old, id: 'a', health: { expired: true } }, { ...old, id: 'b', recall_count: 0 },
    { ...old, id: 'c' }, { ...old, id: 'd', recall_count: 0, health: { useful_count: 1 } }]
  assert.deepEqual(memoryAudit({ facts }, Date.parse('2025-01-01')).issues.map(i => i.type), ['review', 'idle'])
})

test('a changed path, missing record or changed scope blocks batch retirement', () => {
  const a = { ...fact('a', text), applies_to: ['src/**'] }
  assert.ok(sameAuditFact(a, { ...a, recall_count: 2 }))
  for (const changed of [undefined, { ...a, scope: 'shared' }, { ...a, applies_to: ['test/**'] }, { ...a, deprecated: true }])
    assert.equal(sameAuditFact(a, changed), false)
})

test('a truncated SSH page fans out by scope and keeps residual truncation visible', async () => {
  const calls = []
  const data = await readAuditPage('ssh-1', '', () => true, async (query, body, host) => {
    assert.equal(host, 'ssh-1')
    assert.equal(body, null)
    const key = new URLSearchParams(query).get('scope')
    calls.push(key)
    if (!key) return { facts: [], truncated: true, scopes: ['shared', 'project:a&b'] }
    return { facts: [fact(key, 'same', key)], truncated: key === 'shared' }
  })
  assert.deepEqual(calls, [null, 'shared', 'project:a&b'])
  assert.equal(data.truncated, true)
  assert.equal(memoryAudit(data).issues.length, 0)
})

test('panel scans on open, cancellation never writes and confirmed cleanup keeps a sibling', async () => {
  const { runInNewContext } = await import('node:vm')
  const calls = [], states = [], effects = []
  let cursor, allow = false
  const env = {
    React: { Fragment: 'fragment' }, Button: 'button', Failure: 'failure',
    h: (type, props, ...children) => ({ type, props, children }),
    useState(init) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useEffect(fn) { effects.push(fn) },
    window: { confirm: () => allow },
    memoryCall: async (query, body, host) => {
      assert.equal(host, 'ssh-a')
      if (body) calls.push(body)
      return { facts: [fact('1', text), fact('2', text)] }
    },
  }
  const panel = runInNewContext(source + '\nMemoryAuditPanel', env)
  const render = () => {
    cursor = 0
    const tree = panel({ host: 'ssh-a', renderFact: f => f.id, setBusy() {}, reloadPending() {} })
    const flatten = node => !node?.children ? [] : [node, ...node.children.flatMap(flatten)]
    return flatten(tree)
  }
  render()
  effects.forEach(fn => fn())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
  const boxes = () => render().filter(n => n.type === 'input' && n.props.disabled !== undefined)
  boxes()[0].props.onChange()
  assert.equal(boxes()[1].props.disabled, true)
  const cleanup = () => render().find(n => n.type === 'button' && String(n.children[0]).startsWith('废弃所选')).props.onClick()
  await cleanup()
  assert.equal(calls.length, 0)
  allow = true
  await cleanup()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, '1')
  assert.equal(calls[0].action, 'deprecate')
  assert.match(calls[0].reason, /保留 2/)
})
