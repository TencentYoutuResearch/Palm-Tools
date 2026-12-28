import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreviewWorkspaceScope } from '../src/preview-workspace-scope.js'

function fixture({ partner = false, links = {} } = {}) {
  const reads = [], calls = []
  const live = new Map()
  const rows = new Map()
  const services = {
    sessions: live,
    remoteAccess: { allows: () => true },
    sessionController: { listState: { summaryFor: session => session.header, summarizeCold: record => record.header } },
    sessionPersistence: {
      async stat(id, { signal }) {
        signal?.throwIfAborted()
        reads.push(id)
        return rows.has(id) ? { header: { id, ...rows.get(id) } } : undefined
      },
    },
  }
  rows.set('root', { cwd: '/root', parentSessionId: 'parent' })
  rows.set('parent', { cwd: '/parent' })
  let time = 0
  const admin = { async call(path) {
    const endpoint = path.replace('/api/v1/messaging/', '')
    calls.push(endpoint)
    if (endpoint === 'workbench/documents/session-tree') return { value: { links } }
    if (endpoint === 'workbench/bots/owner?session_id=parent') return { bot_id: partner ? 'bot' : null }
    if (endpoint.startsWith('workbench/bots/owner?')) return {}
    if (endpoint === 'workbench/bots') return { bots: [{ id: 'bot', default_cwd: '/bot' }] }
    return {}
  } }
  const scope = createPreviewWorkspaceScope({ sessions: live, get: key => services[key] }, admin, () => time)
  return { ...scope, reads, calls, live, rows, services, advance: ms => { time += ms } }
}

test('partner ownership is resolved from ancestry before 255 cold descendants', async () => {
  const links = Object.fromEntries(Array.from({ length: 255 }, (_, i) => ['child-' + i, { parent: 'root' }]))
  const { registeredRoots, reads, live } = fixture({ partner: true, links })
  live.set('child-0', { header: { cwd: '/active-child' } })
  const absolute = await registeredRoots('root', '/root', undefined, { relative: false })
  assert.equal(absolute.localPartner, true)
  assert.deepEqual(absolute.roots, ['/bot', '/root', '/parent'])
  const relative = await registeredRoots('root', '/root')
  assert.deepEqual(relative.roots, ['/bot', '/root', '/parent', '/active-child'])
  assert.deepEqual(reads, ['root', 'parent'])
})

test('root lookups share in-flight work, cache by session and cwd, and expire after 15 seconds', async () => {
  const { registeredRoots, reads, calls, advance } = fixture({ links: { child: { parent: 'root' } } })
  const first = new AbortController()
  const abandoned = registeredRoots('root', '/root', first.signal)
  const surviving = registeredRoots('root', '/root', new AbortController().signal)
  first.abort()
  await assert.rejects(abandoned, { name: 'AbortError' })
  const value = await surviving
  const lookups = () => calls.filter(path => path === 'workbench/documents/session-tree').length
  assert.equal(lookups(), 1)
  assert.equal(await registeredRoots('root', '/root'), value)
  assert.equal(lookups(), 1)
  await registeredRoots('root', '/another-cwd')
  await registeredRoots('other', '/root')
  assert.equal(lookups(), 3)
  assert.deepEqual(reads, ['root', 'parent', 'child', 'other'])
  advance(15_000)
  assert.notEqual(await registeredRoots('root', '/root'), value)
  assert.equal(lookups(), 4)
  assert.deepEqual(reads, ['root', 'parent', 'child', 'other'])
  advance(15_000)
  await registeredRoots('root', '/root')
  assert.deepEqual(reads, ['root', 'parent', 'child', 'other', 'child'])
})

test('a final waiter disconnect cancels the shared scan and a retry starts fresh', async () => {
  const { registeredRoots, reads, services } = fixture({ links: {
    first: { parent: 'root' }, second: { parent: 'root' },
  } })
  const entered = Promise.withResolvers(), cancelled = Promise.withResolvers()
  const stat = services.sessionPersistence.stat
  services.sessionPersistence.stat = async (id, options) => {
    if (id === 'first') {
      entered.resolve()
      await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
        reject(options.signal.reason)
        cancelled.resolve()
      }, { once: true }))
    }
    return stat(id, options)
  }
  const controller = new AbortController()
  const request = registeredRoots('root', '/root', controller.signal)
  await entered.promise
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  await cancelled.promise
  assert.deepEqual(reads, ['root', 'parent'])
  services.sessionPersistence.stat = stat
  await registeredRoots('root', '/root')
  assert.deepEqual(reads, ['root', 'parent', 'first', 'second'])
})
