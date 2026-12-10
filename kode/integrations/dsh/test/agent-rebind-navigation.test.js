/** Promoting a blank conversation's Agent rebuilds that Session on the Host; the client view must stay usable. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const settle = async (ready, turns = 40) => { for (let turn = 0; turn < turns && !ready(); turn++) await new Promise(resolve => setImmediate(resolve)) }

async function fixture({ routed = true, relayed = true, resident: hasResident = true, switchDuringSelection = false } = {}) {
  const calls = [], registry = []
  let reads = 0
  const codex = { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin' }
  const blank = { id: 'draft', blank: true, projectionValues: {} }
  // The resident client Session, as dsh alpha.3 keeps it: `removed` is flagged by the Host's
  // `api-session/removed` relay and nothing clears it; `resync()` is its public rebuild.
  const projections = { kind: 'resident-store' }
  const projectionStores = new Map([[blank.id, projections]])
  const resident = {
    removed: false, resyncs: 0, projections,
    getSnapshot() { return { sessionId: blank.id, removed: this.removed } },
    async resync() { this.resyncs += 1 },
  }
  // The directory read sees a blank without a binding. The Host disposes and resumes the Session
  // while promoting it, relaying the removal before the selection answers.
  const respond = async (url, options) => {
    if (options?.method !== 'POST') { reads++; return { ok: true, json: async () => ({ profiles: [codex], defaultProfileId: 'codex', binding: null, canChangeAgent: true }) } }
    calls.push(['select'])
    if (relayed) {
      resident.removed = true
      projectionStores.set(blank.id, { kind: 'replacement-store' })
    }
    // Another action moved this view to a different Host before the answer arrived.
    if (switchDuringSelection) transport.current = 'ssh-host'
    return { ok: true, json: async () => ({ rebound: true, selected: { provider: 'kode-agent-codex', model: 'm' } }) }
  }
  const transport = {
    current: 'local', subscribe: () => () => {}, getSnapshot: () => ({ current: 'local' }), path: url => url, fetch: respond,
    select: async (...args) => { calls.push(['select-host', ...args]) },
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: fn => fn(), useRef: value => ({ current: value }), useMemo: fn => fn(), useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, get) => get(),
  }
  const primitives = new Proxy({}, { get: (_object, key) => key })
  let plugin, released = false
  vm.runInNewContext(source, {
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout, requestAnimationFrame: fn => queueMicrotask(fn),
    window: { addEventListener() {}, removeEventListener() {}, __ModuleLoader__: { load: definition => { plugin = definition.factory(name => name === 'react' ? react : primitives) } } },
    AbortController, setInterval: () => 0, clearInterval() {}, fetch: respond,
    document: { createElement: () => ({ remove() {} }), head: { append() {} } },
  })
  const entries = name => registry.filter(row => row.options.name === name)
  const ctx = {
    provide(name, value) { this[name] = value }, get(name) { return name === 'uiWorkspace' ? { clearMain() { released = true } } : this[name] },
    sessions: {
      manager: { projectionStores },
      refresh: async () => { calls.push(['refresh']) },
      binding: id => id === blank.id && hasResident ? { session: resident } : undefined,
      list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { [blank.id]: blank } }) },
    },
    remote: { $host: { isLoopback: true } }, workspaces: {},
    slots: {
      entries, subscribe: () => () => {}, inject: (_name, callback) => callback(),
      register: (options, component) => { registry.push({ options, component }); return () => {} },
    },
    inject: (_names, callback) => callback(ctx), effect: callback => { callback() },
    ...(routed ? { kodeTransport: transport } : {}),
  }
  plugin.apply(ctx)
  registry.find(row => row.options.id === 'kode-agent').component({ sessionId: 'draft', sessions: ctx.sessions })
  await settle(() => calls.some(row => row[0] === 'select'))
  await settle(() => false, 12)
  return { calls, released, resident, reads, projectionStores }
}

test('a promoted Agent keeps the bound view and clears the removed flag the Host relay left behind', async () => {
  for (const routed of [true, false]) {
    const { calls, released, resident, reads, projectionStores } = await fixture({ routed })
    assert.equal(released, false, 'the main view is never released')
    assert.deepEqual(calls.filter(row => row[0] !== 'select'), [], 'no Host or Session navigation follows a promotion')
    assert.equal(calls.filter(row => row[0] === 'select').length, 1, 'exactly one selection reaches the Host')
    assert.equal(resident.removed, false, 'the resident Session is no longer removed')
    assert.equal(resident.resyncs, 1, 'dsh republishes the Session through its own rebuild')
    assert.equal(projectionStores.get('draft'), resident.projections, 'live projection frames reattach to the resident Session store')
    assert.ok(reads >= 2, 'the Agent directory still reloads after the selection')
  }
})

test('a Session the Host did not relay as removed is left alone', async () => {
  const intact = await fixture({ relayed: false })
  assert.equal(intact.released, false)
  assert.equal(intact.resident.resyncs, 0)
  assert.equal(intact.resident.removed, false)
})

test('a Host that changed while the selection was in flight is not touched', async () => {
  const moved = await fixture({ switchDuringSelection: true })
  assert.equal(moved.released, false)
  assert.equal(moved.resident.resyncs, 0, 'the Session now belongs to another Host view')
  assert.deepEqual(moved.calls.filter(row => row[0] !== 'select'), [], 'nothing navigates to the former Host')
})

test('without a resident client Session the promotion still completes', async () => {
  const { calls, released } = await fixture({ hasResident: false })
  assert.equal(released, false)
  assert.equal(calls.filter(row => row[0] === 'select').length, 1)
  assert.deepEqual(calls.filter(row => row[0] !== 'select'), [])
})
