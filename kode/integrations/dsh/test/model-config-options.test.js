import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start)) }
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const text = tree => !tree || typeof tree !== 'object' ? (typeof tree === 'string' || typeof tree === 'number' ? String(tree) : '') : tree.children.map(text).join('')
// Objects built inside the vm sandbox carry that realm's prototypes; compare their plain shape.
const plain = value => JSON.parse(JSON.stringify(value))

const contextOption = { id: 'context', name: 'Context', description: '上下文窗口', defaultValue: '256k', options: [{ value: '256k', name: '256K' }, { value: '500k', name: '500K' }] }
const optimizeOption = { id: 'optimize_for', name: 'Optimize For', options: [{ value: 'balanced', name: 'Balanced' }, { value: 'cost', name: 'Cost' }] }

function modelControlScope(data, requests) {
  let cursor = 0, mounted = false
  const state = []
  const scope = {
    h, Menu: 'Menu', Trigger: 'Trigger', Failure: 'Failure', FastSwitch: 'FastSwitch', IconCheckOutlineRegular: 'Check', React: {}, document: { activeElement: null },
    useRef: initial => { const index = cursor++; if (!(index in state)) state[index] = { current: initial }; return state[index] },
    useState: initial => { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = value }] },
    useEffect: fn => { if (!mounted) fn() },
    useDirectory: () => ({ id: 'session', data, busy: false, store: { load: () => Promise.resolve(), operate: body => { requests.push(body); return Promise.resolve() } } }),
  }
  vm.runInNewContext(between('  // Model and effort open as native submenus', '  async function projectCall'), scope)
  return { render: () => { cursor = 0; const tree = scope.ModelControl({ sessionId: 'session', sessions: {} }); mounted = true; return tree.children[0] } }
}

test('a model that advertises parameters renders one submenu per parameter and hides them for models that do not', () => {
  const requests = []
  const data = {
    currentProfile: { id: 'agent' }, profiles: [],
    models: [
      { id: 'grok', provider: 'kode-agent-cursor', name: 'Grok', reasoningEfforts: [{ id: 'high' }, { id: 'medium' }], fastCapability: {}, modelConfigOptions: [contextOption, optimizeOption] },
      { id: 'plain', provider: 'kode-agent-cursor', name: 'Plain' },
    ],
    selection: { provider: 'kode-agent-cursor', model: 'grok', reasoningEffort: 'high' }, fast: false,
    modelConfig: { context: '500k' },
  }
  const { render } = modelControlScope(data, requests)
  const menu = render()
  assert.deepEqual(Array.from(menu.props.items.filter(row => row.id), row => row.id), ['models', 'effort', 'fast', 'config:0', 'config:1', 'reload'])
  // The saved value wins over the advertised default; an unset parameter falls back to its default.
  assert.equal(text(menu.props.items.find(row => row.id === 'config:0').label), 'Context500K')
  assert.equal(text(menu.props.items.find(row => row.id === 'config:1').label), 'Optimize For默认')
  const context = menu.props.items.find(row => row.id === 'config:0').submenu
  assert.deepEqual(Array.from(context, row => row.id), ['config:0:0', 'config:0:1'])
  assert.equal(context[1].icon.type, 'Check', 'the saved value carries the check')
  assert.equal(context[0].icon.type, 'span')
  // Switching to a model without advertised parameters removes every parameter row.
  data.selection = { provider: 'kode-agent-cursor', model: 'plain' }
  const plain = render()
  assert.deepEqual(Array.from(plain.props.items.filter(row => row.id), row => row.id), ['models', 'reload'])
})

test('choosing a parameter submits only that parameter and leaves the current value alone', () => {
  const requests = []
  const data = {
    currentProfile: { id: 'agent' }, profiles: [],
    models: [{ id: 'grok', provider: 'kode-agent-cursor', name: 'Grok', modelConfigOptions: [contextOption, optimizeOption] }],
    selection: { provider: 'kode-agent-cursor', model: 'grok' }, modelConfig: { context: '500k' },
  }
  const { render } = modelControlScope(data, requests)
  const menu = render()
  menu.props.onSelect('config:0:0')
  assert.deepEqual(plain(requests.at(-1)), { action: 'select', profileId: 'agent', sessionId: 'session', provider: 'kode-agent-cursor', model: 'grok', modelConfig: { context: '256k' } })
  assert.equal(Object.keys(requests.at(-1).modelConfig).length, 1, 'unrelated parameters are not resubmitted')
  menu.props.onSelect('config:1:1')
  assert.deepEqual(plain(requests.at(-1).modelConfig), { optimize_for: 'cost' })
  const before = requests.length
  menu.props.onSelect('config:0:1')
  assert.equal(requests.length, before, 'choosing the current value sends nothing')
})

test('effort and Fast keep their own fields beside model parameters', () => {
  const requests = []
  const data = {
    currentProfile: { id: 'agent' }, profiles: [],
    models: [{ id: 'grok', provider: 'kode-agent-cursor', name: 'Grok', reasoningEfforts: [{ id: 'high' }, { id: 'medium' }], fastCapability: {}, modelConfigOptions: [contextOption] }],
    selection: { provider: 'kode-agent-cursor', model: 'grok', reasoningEffort: 'high' }, fast: false, modelConfig: { context: '256k' },
  }
  const { render } = modelControlScope(data, requests)
  const menu = render()
  menu.props.onSelect('effort:medium')
  assert.equal(requests.at(-1).reasoningEffort, 'medium')
  assert.equal(requests.at(-1).modelConfig, undefined, 'changing effort never sends parameters')
  menu.props.items.find(row => row.id === 'fast').label.children[1].props.onChange(true)
  assert.deepEqual([requests.at(-1).fast, requests.at(-1).reasoningEffort, requests.at(-1).modelConfig], [true, 'high', undefined])
})

test('the default model editor reads defaultModelSelection.modelConfig and submits a partial map', () => {
  const saved = []
  const scope = { h, SelectField: 'SelectField', FastSwitch: 'FastSwitch' }
  vm.runInNewContext(between('  function DefaultModelSettings(', '  function AgentModelDefaults('), scope)
  const data = {
    selectedProfileId: 'cursor',
    models: [{ id: 'grok', name: 'Grok', reasoningEfforts: [{ id: 'medium' }, { id: 'high' }], fastCapability: {}, modelConfigOptions: [contextOption, optimizeOption] }],
    defaultModelSelection: { model: 'grok', reasoningEffort: 'medium', fast: false, modelConfig: { context: '500k' } },
  }
  const render = () => scope.DefaultModelSettings({ data, disabled: false, onChange: body => saved.push(body) })
  const fields = render().children.filter(row => row?.type === 'SelectField')
  assert.deepEqual(Array.from(fields, row => row.props.label), ['默认模型', '推理强度', 'Context', 'Optimize For'])
  assert.equal(fields[2].props.value, '500k', 'the saved default wins over the advertised default')
  assert.equal(fields[3].props.value, '', 'an unset parameter has no value to show')
  fields[3].props.onChange('cost')
  assert.deepEqual(plain(saved.at(-1)), { action: 'set-default-model', profileId: 'cursor', model: 'grok', modelConfig: { optimize_for: 'cost' } })
  // A model without advertised parameters renders the existing fields alone.
  data.models = [{ id: 'plain', name: 'Plain' }]
  data.defaultModelSelection = { model: 'plain' }
  assert.deepEqual(Array.from(render().children.filter(row => row?.type === 'SelectField'), row => row.props.label), ['默认模型'])
})
