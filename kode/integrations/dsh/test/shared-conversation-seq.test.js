/** SharedConversation history cursors: exclusive seq when available, legacy ts otherwise. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const start = source.indexOf('  function SharedConversation(')
const end = source.indexOf('  const filePreviewTab')
assert.ok(start > 0 && end > start, 'SharedConversation source slice must exist')

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** Runs the component slice with stateful React hooks and a fake history host. */
function createHarness(responses) {
  const urls = [], state = new Map(), timers = []
  let hook = 0, cleanup, mounted = false
  const scope = {
    useState(initial) {
      const key = hook++
      if (!state.has(key)) state.set(key, typeof initial === 'function' ? initial() : initial)
      return [state.get(key), next => state.set(key, typeof next === 'function' ? next(state.get(key)) : next)]
    },
    useEffect(fn) { if (!mounted) { mounted = true; cleanup = fn() } },
    React: { useRef: value => ({ current: value }), useMemo: fn => fn() },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Button: 'Button', Failure: 'Failure', RemoteMediaMarkdown: 'RemoteMediaMarkdown', markdownLabels: {},
    splitAttachmentText: text => ({ text, attachments: [] }),
    sharedDrafts: new Map(), showShared() {},
    fetchHost: (url, options) => scope.fetch(url, options),
    parseHostJson: response => response.json(),
    fetch: async url => {
      urls.push(String(url))
      // Deliberately ignores from/after_seq like an older Host: the client must dedupe itself.
      return { ok: true, json: async () => responses.shift() ?? { events: [] } }
    },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout() {},
    AbortController,
  }
  const component = vm.runInNewContext(source.slice(start, end) + '\nSharedConversation', scope)
  return {
    urls, state,
    render() { hook = 0; return component({ target: { session: { id: 42, title: '会话' }, host: 'local' } }) },
    rows() {
      const tree = this.render()
      const messages = tree.children.find(child => child?.props?.className === 'kode-shared-messages')
      return (messages?.children ?? []).filter(child => child?.props?.className === 'kode-relay')
    },
    async step() {
      await settle()
      const next = timers.shift()
      if (next) next()
      await settle()
    },
    stop: () => cleanup?.(),
  }
}

const sequenced = (seq, ts, id, text) => ({ seq, ts, type: 'message', payload: { id, role: 'assistant', text } })
const legacy = (ts, id, text) => ({ ts, type: 'message', payload: { id, role: 'assistant', text } })

test('seq-bearing events advance the exclusive after_seq cursor and dedupe replayed rows', async () => {
  const h = createHarness([
    { events: [sequenced(7, 1000, 'a', 'A'), sequenced(8, 1000, 'b', 'B')], cursor_seq: 8, latest_seq: 8 },
    { events: [sequenced(8, 1001, 'b', 'B'), sequenced(9, 2000, 'c', 'C')], cursor_seq: 9, latest_seq: 9 },
    { events: [], cursor_seq: 9, latest_seq: 9 },
  ])
  h.render()
  await h.step(); await h.step()
  assert.deepEqual(h.urls, [
    '/api/kode/shared-session?id=42',
    '/api/kode/shared-session?id=42&from=1001&wait_ms=10000&after_seq=8',
    '/api/kode/shared-session?id=42&from=2001&wait_ms=10000&after_seq=9',
  ])
  assert.deepEqual(Array.from(h.state.get(0), event => event.seq), [7, 8, 9])
  assert.equal(h.rows().length, 3)
  h.stop()
})

test('old hosts without seq keep the legacy ts cursor and never see after_seq', async () => {
  const h = createHarness([
    { events: [legacy(1000, 'a', 'A'), legacy(1001, 'b', 'B')] },
    { events: [legacy(1000, 'a', 'A'), legacy(1001, 'b', 'B'), legacy(2000, 'c', 'C')] },
    { events: [] },
  ])
  h.render()
  await h.step(); await h.step()
  assert.deepEqual(h.urls, [
    '/api/kode/shared-session?id=42',
    '/api/kode/shared-session?id=42&from=1002&wait_ms=10000',
    '/api/kode/shared-session?id=42&from=2001&wait_ms=10000',
  ])
  assert.deepEqual(Array.from(h.state.get(0), event => event.ts), [1000, 1001, 2000])
  assert.ok(h.urls.every(url => !url.includes('after_seq')))
  h.stop()
})

test('mixed seq/ts events never drop seq-less rows and prefer seq as the id-less merge key', async () => {
  const sameSeq = [
    { seq: 5, ts: 1010, type: 'message', payload: { role: 'assistant', text: 'part 1' } },
    { seq: 5, ts: 1011, type: 'message', payload: { role: 'assistant', text: 'part 2' } },
  ]
  const h = createHarness([
    { events: [sequenced(5, 1000, 'a', 'A'), legacy(1001, 'b', 'B'), ...sameSeq], cursor_seq: 5, latest_seq: 20 },
    { events: [sequenced(5, 1000, 'a', 'A'), legacy(1001, 'b', 'B'), sequenced(6, 1002, 'c', 'C'), legacy(2000, 'd', 'D')], cursor_seq: 6, latest_seq: 21 },
    { events: [] },
  ])
  h.render()
  await h.step(); await h.step()
  assert.deepEqual(h.urls.slice(0, 3), [
    '/api/kode/shared-session?id=42',
    '/api/kode/shared-session?id=42&from=1012&wait_ms=10000&after_seq=5',
    '/api/kode/shared-session?id=42&from=2001&wait_ms=10000&after_seq=6',
  ])
  assert.deepEqual(Array.from(h.state.get(0), event => event.seq ?? event.ts), [5, 1001, 5, 5, 6, 2000])
  // Two id-less rows with the same seq fold into one message row; none are lost.
  assert.equal(h.rows().length, 5)
  h.stop()
})
