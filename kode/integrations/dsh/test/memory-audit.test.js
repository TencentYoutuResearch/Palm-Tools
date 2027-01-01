import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext, runInThisContext } from 'node:vm'
import { dictionaries, readTable } from '../scripts/i18n-table.js'

const source = readFileSync(new URL('../src/agent-client/memory-audit.js', import.meta.url), 'utf8')
const evaluate = names => runInThisContext('((kodeT, formatMemoryTime) => {' + source + `\nreturn { ${names} } })(key => key, value => String(value ?? ''))`)
const { memoryAudit, sameAuditFact, readAuditPage } = evaluate('memoryAudit, sameAuditFact, readAuditPage')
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

test('a truncated SSH page fan-out keeps the friendly scope names of the first page', async () => {
  const calls = []
  const data = await readAuditPage('ssh-1', '', () => true, async (query, body, host) => {
    assert.equal(host, 'ssh-1')
    assert.equal(body, null)
    const key = new URLSearchParams(query).get('scope')
    calls.push(key)
    if (!key) return { facts: [], truncated: true, scopes: ['shared', 'project:a&b'], scope_subjects: { 'project:a&b': { project_name: 'A & B' } } }
    return { facts: [fact(key, 'same', key)], truncated: key === 'shared', scope_subjects: {} }
  })
  assert.deepEqual(calls, [null, 'shared', 'project:a&b'])
  assert.equal(data.truncated, true)
  assert.deepEqual(data.scope_subjects, { 'project:a&b': { project_name: 'A & B' } })
  assert.equal(memoryAudit(data).issues.length, 0)
})

test('findings carry structured facts instead of display copy', () => {
  const now = Date.parse('2026-12-17T00:00:00Z')
  const facts = [fact('due', '到期', 's'), fact('flagged', '存疑', 's'), { ...fact('old', '很早之前写入的一条长期规则'), created: '2020-01-01', recall_count: 0 }]
  facts[0].created = facts[1].created = '2026-12-01'
  facts[0].health = { needs_review: true }
  facts[1].health = { needs_review: true, invalid_count: 2 }
  const report = memoryAudit({ facts, edges: [{ kind: 'contradicts', source: 'due', target: 'flagged' }] }, now)
  assert.deepEqual(report.issues.map(i => [i.type, i.cause]), [['conflict', undefined], ['review', 'due'], ['review', 'flagged'], ['idle', undefined]])
  const similar = memoryAudit({ facts: [fact('a', text), fact('b', text.replace('所有', '全部'))] }).issues[0]
  assert.equal(similar.type, 'similar')
  assert.ok(similar.similarity >= 0.75 && similar.similarity < 1)
  for (const issue of [...report.issues, similar]) assert.equal('reason' in issue, false, 'the report never carries a localized sentence')
})

test('inline diff marks only what changed, down to a single CJK character', () => {
  const before = 'GUI 约定：从 `~/Library/avatars/{running,awaiting,idle}` 加载四帧动画，running 含嵌套变体。'
  const after = 'GUI 约定：从 `~/Library/avatars/{running,awaiting,idle,error}` 加载四帧动画，running 含嵌套变体。'
  const { before: left, after: right } = memoryDiff(before, after)
  assert.equal(left.map(run => run.text).join(''), before)
  assert.equal(right.map(run => run.text).join(''), after)
  assert.deepEqual(left.map(run => run.type), ['same'], 'the unchanged side carries no mark')
  assert.deepEqual(right.filter(run => run.type !== 'same').map(run => run.text), [',error'])
  assert.equal(right.length, 3, 'the inserted span is one run between the shared head and tail')
  const negated = memoryDiff('不要使用 Mutex 同时 wait 和 kill', '要使用 Mutex 同时 wait 和 kill')
  assert.deepEqual(negated.before.filter(run => run.type === 'del').map(run => run.text), ['不'])
  assert.deepEqual(memoryDiff('相同', '相同').before.map(run => run.type), ['same'])
})

test('an oversized changed middle degrades to whole-block marks instead of blocking the page', () => {
  const before = '甲'.repeat(2500) + '旧', after = '乙'.repeat(2500) + '新'
  const { before: left, after: right } = memoryDiff(before, after)
  assert.equal(left.map(run => run.text).join(''), before)
  assert.equal(right.map(run => run.text).join(''), after)
  assert.deepEqual(left.map(run => run.type), ['del'])
  assert.deepEqual(right.map(run => run.type), ['ins'])
})

test('metadata comparison lists only the fields that differ, short IDs show their distinguishing tail', () => {
  const a = { ...fact('01KVG9ZNH1YR4GD8YJ83AWFZSE', 'x'), created: '2026-06-20T00:03:00Z', recall_count: 0, tags: ['gui'], applies_to: [] }
  const b = { ...fact('01KVGA7MK0CE56KAX0K8CZNSMP', 'x'), created: '2026-06-20T00:08:00Z', recall_count: 1, tags: ['gui'], applies_to: ['src/**'] }
  const rows = memoryFieldDiff([a, b]).map(row => row.key)
  assert.deepEqual(rows, ['created', 'applies_to', 'recall_count'])
  assert.deepEqual(memoryFieldDiff([a, { ...a, id: 'other' }]), [])
  assert.equal(memoryShortId('01KVGA7MK0CE56KAX0K8CZNSMP'), '…X0K8CZNSMP')
  assert.equal(memoryShortId('01FACT'), '01FACT')
})

const { memoryDiff, memoryFieldDiff, memoryShortId } = evaluate('memoryDiff, memoryFieldDiff, memoryShortId')

// The panel under a dictionary-bound translator: every label must come out in the interface
// language, exactly as the `h` wrapper does it for string children and display props.
async function mount({ facts = [], edges, kodeT = (key, params) => key.replace(/\{(\w+)\}/g, (match, name) => params && name in params ? String(params[name]) : match), call, confirm = () => false } = {}) {
  const calls = [], states = [], effects = []
  let cursor
  const text = value => typeof value === 'string' ? kodeT(value) : value
  const env = {
    React: { Fragment: 'fragment' }, Button: 'button', Switch: 'Switch', Failure: 'failure', SkeletonBar: 'skeleton', MemoryText: 'memory-text',
    kodeT, memoryErrorText: error => error.message, memoryDiffBody: (runs, mark) => runs.map(run => run.text),
    formatMemoryTime: value => value ? new Date(value).toISOString().slice(5, 16) : '',
    memorySubjectLabel: (subject, key) => subject?.project_name ?? key, MEMORY_KIND_LABELS: { recipe: '配方' },
    factParts: (f, options) => [{ type: 'parts', props: options, children: [f.id] }],
    h: (type, props, ...children) => ({ type, props: props && Object.fromEntries(Object.entries(props).map(([key, value]) =>
      ['title', 'aria-label', 'label'].includes(key) ? [key, text(value)] : [key, value])), children: children.map(text) }),
    useState(init) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useRef(init) { const i = cursor++; if (!(i in states)) states[i] = { current: init }; return states[i] },
    useEffect(fn) { effects.push(fn) },
    document: { hidden: false },
    window: { confirm: () => confirm() },
    localStorage: { getItem() { return null }, setItem() {} },
    navigator: { clipboard: { writeText: async value => { calls.push({ clipboard: value }) } } },
    setTimeout, clearTimeout, setInterval, clearInterval,
    memoryCall: async (query, body, host) => {
      assert.equal(host, 'ssh-a')
      if (body) calls.push(body)
      return call ? call(query, body) : { facts, edges }
    },
  }
  const panel = runInNewContext(source + '\nMemoryAuditPanel', env)
  const props = { host: 'ssh-a', hostLabel: 'Host A', refresh: 0, resolvedId: '', busy: false, setBusy() {}, reloadPending() {}, factParts: env.factParts }
  const nodes = []
  const walk = node => { if (!node || typeof node !== 'object') return; nodes.push(node); [].concat(node.children ?? []).forEach(walk) }
  const textOf = node => { const out = []; const visit = part => { if (!part || typeof part !== 'object') return; for (const child of [].concat(part.children ?? [])) typeof child === 'string' ? out.push(child) : visit(child) }; visit(node); return out.join('') }
  const render = (overrides = {}) => {
    cursor = 0
    nodes.length = 0
    walk(panel({ ...props, ...overrides }))
    return nodes.slice()
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const flush = () => { for (const fn of effects.splice(0)) fn() }
  render()
  flush()
  await settle()
  return { render, settle, flush, calls, states, textOf }
}

test('panel scans on open, cancellation never writes and confirmed cleanup keeps a sibling', async () => {
  const allowAnswer = []
  const view = await mount({ facts: [fact('1', text), fact('2', text)], confirm: () => allowAnswer.shift() ?? false })
  const { render, calls } = view
  assert.equal(calls.length, 0)
  const boxes = () => render().filter(n => n.type === 'input' && n.props.type === 'checkbox' && n.props.role !== 'switch')
  assert.equal(boxes().length, 2)
  boxes()[0].props.onChange()
  assert.equal(boxes()[1].props.disabled, true, 'a pair always keeps one entry')
  const cleanup = () => render().find(n => n.type === 'button' && n.props.className === 'kode-delete kode-audit-cleanup').props.onClick()
  await cleanup()
  assert.equal(calls.length, 0)
  allowAnswer.push(true)
  await cleanup()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, '1')
  assert.equal(calls[0].action, 'deprecate')
  assert.match(calls[0].reason, /保留 2/)
  // The kept entry is named and outlined while the picked one is marked for deprecation.
  const panes = () => render().filter(n => n.props?.className?.split(' ').includes('kode-audit-pane'))
  assert.deepEqual(panes().map(n => n.props['data-keep'] || n.props['data-selected']), [true, true])
  assert.match(render().find(n => n.props?.className?.split(' ').includes('kode-audit-group-note')).children.join(''), /将废弃 1 条，保留 1 条/)
})

test('keeping one entry selects its siblings and a stale vault refuses to retire anything', async () => {
  const fresh = [fact('1', text), fact('2', text), fact('3', text)]
  let current = fresh
  const view = await mount({ facts: fresh, call: (query, body) => body ? { ok: true } : { facts: current }, confirm: () => true })
  const keep = () => view.render().find(n => n.type === 'button' && n.children.includes('保留此条，废弃其余'))
  keep().props.onClick()
  const panes = () => view.render().filter(n => n.props?.className?.split(' ').includes('kode-audit-pane'))
  assert.deepEqual(panes().map(n => n.props['data-keep'] || n.props['data-selected']), [true, true, true])
  assert.equal(view.render().filter(n => n.props?.className === 'kode-audit-kept').length, 1, 'exactly one entry is announced as kept')
  assert.match(view.textOf(view.render().find(n => n.props?.className?.split(' ').includes('kode-audit-group-note'))), /将废弃 2 条，保留 1 条/)
  // Picking the kept entry instead moves the selection to the former favourite.
  keep().props.onClick()
  assert.deepEqual(panes().map(n => n.props['data-keep'] || n.props['data-selected']), [true, true, true])
  current = [fact('1', text + ' 已被修改'), fact('2', text), fact('3', text)]
  await view.render().find(n => n.type === 'button' && n.props.className === 'kode-delete kode-audit-cleanup').props.onClick()
  assert.deepEqual(view.calls, [], 'a changed entry blocks the whole batch before any write')
  await view.settle()
  assert.equal(view.render().some(n => n.props?.['data-tone'] === 'error'), true)
})

test('filter chips count every category and an empty category is announced as dimmed', async () => {
  const due = fact('due', '到期内容', 's')
  due.created = '2026-12-01'; due.health = { needs_review: true }
  const view = await mount({ facts: [fact('1', text), fact('2', text), due] })
  const chips = () => view.render().filter(n => n.type === 'button' && n.props['aria-pressed'] !== undefined && n.props.className === undefined)
  assert.deepEqual(chips().map(view.textOf), ['全部2', '正文重复1', '疑似重复0', '已知冲突0', '待复核1', '长期未用0'])
  assert.deepEqual(chips().map(n => n.props['data-empty']), [undefined, undefined, true, true, undefined, true])
  chips()[1].props.onClick()
  const shown = view.render().filter(n => n.props?.className === 'kode-audit-group')
  assert.deepEqual(shown.map(n => n.props['data-type']), ['exact'])
  chips()[2].props.onClick()
  assert.match(view.textOf(view.render().find(n => n.props?.className === 'kode-audit-empty')), /当前范围内没有符合此分类的建议/)
})

test('in English nothing in the audit tab is left in Chinese except the memories themselves', async () => {
  const en = dictionaries(await readTable()).en
  const translate = (key, params) => (en[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => params && name in params ? String(params[name]) : match)
  const due = fact('01KVG9ZNH1YR4GD8YJ83AWFZSE', '发布前运行 `cargo test`。')
  due.created = '2026-06-20T00:03:00Z'; due.health = { needs_review: true }; due.title = '到期'
  const near = fact('01KVGA7MK0CE56KAX0K8CZNSMP', text)
  near.created = '2026-06-20T00:08:00Z'
  const view = await mount({ facts: [fact('1', text), fact('2', text), fact('3', text.replace('所有', '全部')), due, near],
    edges: [{ kind: 'contradicts', source: '1', target: '3' }], kodeT: translate })
  const cjk = /[一-鿿]/u
  const own = node => !(typeof node.type === 'function' && node.type === 'memory-text') && !['parts', 'skeleton'].includes(node.type)
  const strings = view.render().filter(own).flatMap(node => [node.children, node.props && Object.entries(node.props).filter(([key]) => key !== 'key').map(([, value]) => value)].flat())
    .filter(value => typeof value === 'string')
  // `fact.title`, bodies and the stored deprecation reason are memory content; every label is translated.
  const leaks = strings.filter(value => cjk.test(value) && !value.includes(text))
  assert.deepEqual(leaks, [])
  const joined = strings.join(' | ')
  for (const expected of ['Rescan', 'Exact duplicates', 'Known conflicts', 'Review due', 'Copy AI review prompt', 'Metadata differences']) assert.ok(joined.includes(expected), expected)
  const copy = view.render().find(n => n.type === 'button' && n.props.className === 'kode-audit-copy' && n.props['data-copied'] === undefined)
  await copy.props.onClick()
  await view.settle()
  assert.match(view.calls[0].clipboard, /^Audit the following memories read-only\./)
  assert.equal(view.render().some(n => n.props?.['data-copied']), true, 'the button confirms the copy')
})

test('a rescan keeps the report on screen, a settled entry fades out and the cleaned list replaces it', async () => {
  let scan = 0
  const view = await mount({ facts: [], call: () => ({ facts: ++scan > 2 ? [fact('2', text)] : [fact('1', text), fact('2', text)] }) })
  const groups = () => view.render().filter(n => n.props?.className === 'kode-audit-group')
  assert.equal(groups().length, 1)
  // The page names the entry it just deprecated and asks for a rescan in the same update.
  view.render({ refresh: 1, resolvedId: '1' })
  view.flush()
  const pending = view.render()
  assert.equal(pending.filter(n => n.props?.className === 'kode-audit-group').length, 1, 'the previous findings stay visible while scanning')
  assert.equal(pending.find(n => n.type === 'button' && n.children.includes('重新扫描')).props.disabled, true)
  assert.deepEqual(pending.filter(n => n.props?.['data-resolving']).map(n => n.props.key), ['1'])
  await new Promise(resolve => setTimeout(resolve, 320))
  const after = groups()
  assert.equal(after.length, 0, 'a single remaining entry is no longer a duplicate')
  assert.equal(view.render().some(n => n.props?.['data-resolving']), false)
})

test('a failed rescan reports the failure and leaves the Rescan button usable', async () => {
  let fail = false
  const view = await mount({ facts: [fact('1', text)], call: () => { if (fail) throw new Error('主机离线'); return { facts: [fact('1', text)] } } })
  fail = true
  view.render({ refresh: 1 })
  view.flush()
  await view.settle()
  const shown = view.render()
  assert.equal(shown.find(n => n.type === 'failure').props.text, '主机离线')
  assert.equal(shown.find(n => n.type === 'button' && n.children.includes('重新扫描')).props.disabled, false)
})
