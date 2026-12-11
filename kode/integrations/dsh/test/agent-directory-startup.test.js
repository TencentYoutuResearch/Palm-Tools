import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { AgentProfiles } from '../src/agent-profiles.js'
import { registerAgentApi } from '../src/agent-api.js'
import { createTestSession } from './session-fixture.js'

/** A cold native CLI probe that takes far longer than the startup budget. */
async function harness({ cachedModels = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kode-agent-startup-'))
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'native', name: 'dsh', type: 'dsh' }])
  const selection = { provider: 'kode-agent-native', model: 'cached-model' }
  const session = createTestSession('conversation')
  const agent = { id: 'conversation', status: 'idle', session, selectModel: () => ({ selected: selection }) }
  const cached = [{ id: 'cached-model', reasoningEfforts: [{ id: 'medium', name: 'Medium' }], defaultReasoningEffort: 'medium' }]
  const ctx = {
    webServer: { register: route => { harnessHandler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: { get: () => agent },
    agentDefaultModel: { currentSelection: () => selection },
    sessionProjections: { stateOf: () => ({ lastTurn: 999 }) },
    sessionController: { modelCatalog: async () => ({ default: selection, groups: [] }) },
  }
  let harnessHandler, probes = 0
  const service = {
    profiles,
    adapter: {
      listModels: async () => { probes++; await new Promise(resolve => setTimeout(resolve, 3000)); return [{ id: 'fresh-model' }] },
      warmModels: async () => cachedModels ? cached : null,
    },
  }
  registerAgentApi(ctx, service)
  const server = http.createServer((req, res) => { void harnessHandler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/kode/agents`
  return {
    get: async query => (await fetch(endpoint + query)).json(),
    probes: () => probes,
    close: () => server.close(),
  }
}

test('a cold model probe never runs on the startup request path', async () => {
  const h = await harness()
  try {
    const started = Date.now()
    const value = await h.get('?session_id=conversation')
    assert.ok(Date.now() - started < 500, `directory answered in ${Date.now() - started}ms`)
    assert.equal(value.modelsPending, undefined, 'a cached catalog is complete')
    assert.equal(value.models[0].id, 'cached-model', 'the last known model is usable immediately')
    assert.equal(value.models[0].reasoning.efforts[0].id, 'medium')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(h.probes(), 0, 'a warm catalog needs no native CLI probe')
  } finally { h.close() }
})

test('without a cached catalog the directory answers immediately with modelsPending', async () => {
  const h = await harness({ cachedModels: false })
  try {
    const started = Date.now()
    const value = await h.get('?session_id=conversation')
    assert.ok(Date.now() - started < 500, `directory answered in ${Date.now() - started}ms`)
    assert.equal(value.modelsPending, true)
    assert.deepEqual(value.models, [])
    for (let i = 0; i < 20 && h.probes() === 0; i++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(h.probes(), 1, 'the probe runs after the response')
  } finally { h.close() }
})

test('an explicit refresh still waits for the complete model catalog', async () => {
  const h = await harness()
  try {
    const value = await h.get('?session_id=conversation&refresh=1')
    assert.equal(value.modelsPending, undefined)
    assert.equal(value.models[0].id, 'fresh-model')
  } finally { h.close() }
})

test('polling a pending catalog does not spawn a probe per request', async () => {
  const h = await harness({ cachedModels: false })
  try {
    for (let i = 0; i < 5; i++) {
      const value = await h.get('?session_id=conversation')
      assert.equal(value.modelsPending, true)
    }
    for (let i = 0; i < 20 && h.probes() === 0; i++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(h.probes(), 1, 'the background probe has a cooldown')
  } finally { h.close() }
})
