import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolvePaBackendRoute } from '../src/pa-api.js'

test('decision queue admits only reads and owner actions', () => {
  for (const method of ['GET', 'POST']) {
    assert.deepEqual(resolvePaBackendRoute(method, '/api/kode/pa/decisions'), {
      method, path: '/api/v1/pa/decisions', hasBody: method === 'POST',
    })
  }
  assert.equal(resolvePaBackendRoute('DELETE', '/api/kode/pa/decisions'), null)
})

test('unified cards route decisions, receipts and promotion through owner activity', async () => {
  const calls = []
  const source = readFileSync(new URL('../src/agent-client/activity-center.js', import.meta.url), 'utf8')
  const render = new Function('useState', 'kodeT', 'activityCall', 'h', 'Button',
    source.slice(source.indexOf('  function UnifiedActivityCard')) + ';return UnifiedActivityCard')
  const nodes = []
  const card = render(x => [x, () => {}], key => key, async input => calls.push(input.body),
    (type, props, ...children) => nodes.push({ type, props, children }), 'button')
  for (const [kind, actions, data, label] of [
    ['request', ['choose'], { review: { options: ['A','B'], recommended_option:'B' } }, '★ B'],
    ['receipt', ['override','complete'], {}, '推翻 ↩'], ['promotion', ['promote'], {}, '确认晋升至 L1'],
  ]) {
    card({ item: { kind, entity_key: kind + ':1', data, actions }, refresh() {} })
    await nodes.find(n => n.children[0] === label).props.onClick()
  }
  assert.deepEqual(calls.map(c => c.action), ['choose','override','promote'])
  assert.equal(calls[0].choice, 'B')
  assert.equal(calls[1].entity_key, 'receipt:1')
})

test('activity action copy has eight-language coverage', () => {
  const table = JSON.parse(readFileSync(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))
  for (const key of ['仅 PA','和 PA 讨论','标记完成','推翻 ↩','认可 ✓','确认晋升至 L1','驳回']) {
    for (const lang of table.$languages.filter(l => l !== table.$source)) assert.ok(table.messages[key][lang])
  }
})

test('saving the single autonomy control derives the legacy drive level', async () => {
  const source = readSection('pa-cockpit.js')
  const save = source.slice(source.indexOf('async function savePolicy()'), source.indexOf('async function saveFile()'))
  const module = `export async function submit(config, paRequest) {
    const syncConfigState = () => {}, setNotice = () => {}, kodeT = k => k
    ${save}
    await savePolicy()
  }`
  const { submit } = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'))
  for (const cap of ['observe', 'L2', 'L1', 'alter_ego']) {
    let payload
    await submit({ default_autonomy_cap: cap, auto_drive_level: 'stale', version: 7 }, async (_, { body }) => {
      payload = body
      return { data: body }
    })
    assert.equal(payload.default_autonomy_cap, cap)
    assert.equal(payload.auto_drive_level, cap === 'observe' ? 'observe_only' : 'l1_safe')
  }
})
