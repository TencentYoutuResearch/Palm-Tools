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

test('queue renders a recommended option, collapsible receipt and explicit promotion', async () => {
  const calls = []
  const queue = {
    requests: [{ request_id: 'q', review: { question: 'Which?', options: ['A', 'B'], recommended_option: 'B' } }],
    receipts: [{ receipt_id: 'r', policy_id: 'pol_a', title: 'Tests' }, { receipt_id: 'old' }],
    feedback: { old: 'endorse' }, policies: [{ promotable: true, policy: { policy_id: 'pol_b', decision_rule: 'Apply\nWhy: repeated' } }],
  }
  const state = [queue, false, '', { r: 'stop' }, 0]
  const source = readFileSync(new URL('../src/agent-client/pa-decision-receipts.js', import.meta.url), 'utf8')
  const nodes = []
  const module = `export function render({ useEffect, useState, kodeLocaleRuntime, paRequest, h }) {
    const kodeT = (key, params) => params ? key.replace(/\\{(\\w+)\\}/g, (m, n) => n in params ? String(params[n]) : m) : key
    ${source}
    return PaDecisionReceipts({})
  }`
  const { render } = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'))
  render({
    useEffect() {}, useState: () => [state.shift(), () => {}], kodeLocaleRuntime: null,
    paRequest: async (_, opts) => calls.push(opts.body), h(type, props, ...children) { nodes.push({ type, props, children }) },
  })
  assert.equal(nodes.filter(n => n.type === 'details').length, 1)
  for (const label of ['★ B', '推翻 ↩', '确认晋升至 L1']) nodes.find(n => n.children[0] === label).props.onClick()
  assert.deepEqual(calls.map(c => c.action), ['choose', 'override', 'promote'])
  assert.equal(calls[1].note, 'stop')
  assert.equal(calls[2].policy_id, 'pol_b')
})

test('decision copy uses the shared eight-language table instead of a zh/en ternary', () => {
  const source = readFileSync(new URL('../src/agent-client/pa-decision-receipts.js', import.meta.url), 'utf8')
  const table = JSON.parse(readFileSync(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))
  const languages = table.$languages.filter(language => language !== table.$source)
  assert.match(source, /function decisionCopy\(key, params\) \{\s*return kodeT\(key, params\)/)
  assert.doesNotMatch(source, /startsWith\('zh'\)/)
  const keys = [...source.matchAll(/\bt\('([^']+)'\s*\)/g)].map(match => match[1])
  assert.ok(keys.length >= 10, 'decision copy keys are rendered through the locale wrapper')
  for (const key of keys) {
    assert.ok(table.messages[key], `"${key}" has no dictionary row`)
    for (const language of languages) assert.ok(table.messages[key][language], `"${key}" has no ${language}`)
  }
})

test('saving the single autonomy control derives the legacy drive level', async () => {
  const source = readFileSync(new URL('../src/agent-client/pa-cockpit.js', import.meta.url), 'utf8')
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
