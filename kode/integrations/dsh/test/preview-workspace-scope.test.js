import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('positive cold summaries expire, reject malformed records, and re-check remoteAccess live', async () => {
  const { previewSession, reads, rows, services, advance } = fixture()
  assert.deepEqual(await previewSession('root'), { cwd: '/root', parent: 'parent', aliases: [] })
  assert.deepEqual(reads, ['root'])

  rows.set('root', { cwd: '/root-updated', parentSessionId: 'parent-updated' })
  advance(5 * 60_000 - 1)
  assert.deepEqual(await previewSession('root'), { cwd: '/root', parent: 'parent', aliases: [] })
  assert.deepEqual(reads, ['root'])

  advance(1)
  assert.deepEqual(await previewSession('root'), { cwd: '/root-updated', parent: 'parent-updated', aliases: [] })
  assert.deepEqual(reads, ['root', 'root'])

  let allowed = false
  services.remoteAccess.allows = ({ kind, id }) => kind === 'session' && id === 'root' && allowed
  assert.equal(await previewSession('root'), null)
  assert.deepEqual(reads, ['root', 'root'])
  allowed = true
  assert.deepEqual(await previewSession('root'), { cwd: '/root-updated', parent: 'parent-updated', aliases: [] })
  assert.deepEqual(reads, ['root', 'root'])

  services.remoteAccess.allows = () => true
  const corruptPayloads = [
    {},
    'corrupt-truthy',
    ['array-summary'],
    { id: 'broken' },
    { cwd: '/missing-id' },
    { id: 'other-id', cwd: '/wrong-id' },
    { id: 'broken', cwd: 123 },
    { id: 'broken', cwd: '   ' },
    { id: 'broken', cwd: '/valid', parentSessionId: 42 },
  ]
  const originalSummarizeCold = services.sessionController.listState.summarizeCold
  rows.set('broken', { cwd: '/repaired' })
  for (const payload of corruptPayloads) {
    services.sessionController.listState.summarizeCold = () => payload
    const result = await previewSession('broken')
    assert.equal(result.cwd, undefined)
  }
  assert.equal(reads.filter(id => id === 'broken').length, corruptPayloads.length)
  services.sessionController.listState.summarizeCold = originalSummarizeCold
  assert.deepEqual(await previewSession('broken'), { cwd: '/repaired', parent: undefined, aliases: [] })
})

test('remoteAccess denial on numeric session ID skips privileged runtime admin fallback', async () => {
  const { previewSession, registeredRoots, calls, reads, services } = fixture()
  const adminCalls = []
  const scope = createPreviewWorkspaceScope(
    { sessions: services.sessions, get: key => services[key] },
    {
      async call(path) {
        adminCalls.push(path)
        if (path === '/api/v1/sessions/123') return { cwd: '/privileged-runtime-cwd', session_uuid: 'uuid-123' }
        if (path.endsWith('workbench/documents/session-tree')) return { value: { links: { 123: { parent: 'allowed' } } } }
        return { bots: [] }
      },
    },
  )
  services.remoteAccess.allows = ({ id }) => id !== '123'
  assert.equal(await scope.previewSession('123'), null)
  assert.deepEqual(adminCalls, [])
  assert.deepEqual(reads, [])

  const resolved = await scope.registeredRoots('allowed', '/allowed')
  assert.equal(adminCalls.includes('/api/v1/sessions/123'), false)
  assert.equal(resolved.roots.includes('/privileged-runtime-cwd'), false)
  assert.deepEqual(calls, [])
})

test('temporary upstream admin errors return degraded roots without caching while 404 still caches', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-preview-scope-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const localWorkspace = join(dir, 'local-workspace')
  const catalogWorkspace = join(dir, 'catalog-workspace')
  const worktrees = join(dir, 'worktrees')
  await Promise.all([mkdir(localWorkspace), mkdir(catalogWorkspace), mkdir(worktrees)])

  let failEndpoint = '/api/v1/messaging/workbench/documents/session-tree'
  let failError = Object.assign(new Error('upstream 502'), { status: 502 })
  const calls = []
  const live = new Map()
  const rows = new Map([
    ['root', { cwd: '/root', parentSessionId: 'parent' }],
    ['parent', { cwd: '/parent' }],
    ['child', { cwd: '/child' }],
  ])
  const services = {
    sessions: live,
    remoteAccess: { allows: () => true },
    workspaceRegistry: { list: () => [{ path: localWorkspace }] },
    sessionController: { listState: { summaryFor: s => s.header, summarizeCold: r => r.header } },
    sessionPersistence: { async stat(id) { return rows.has(id) ? { header: { id, ...rows.get(id) } } : undefined } },
  }
  let time = 0
  const admin = {
    async call(path) {
      calls.push(path)
      if (failEndpoint && path.startsWith(failEndpoint)) throw failError
      if (path.endsWith('workbench/workspaces')) return { workspaces: [{ path: catalogWorkspace }] }
      if (path.endsWith('integrations')) return { worktree_root_dir: worktrees }
      if (path.endsWith('workbench/documents/session-tree')) return { value: { links: { child: { parent: 'root' } } } }
      if (path.endsWith('workbench/bots')) return { bots: [{ id: 'bot', default_cwd: '/bot' }] }
      if (path.includes('workbench/bots/owner?')) return { bot_id: null }
      return {}
    },
  }
  const { registeredRoots } = createPreviewWorkspaceScope({ sessions: live, get: key => services[key] }, admin, () => time)

  for (const endpoint of [
    '/api/v1/messaging/workbench/documents/session-tree',
    '/api/v1/messaging/workbench/workspaces',
    '/api/v1/messaging/integrations',
    '/api/v1/messaging/workbench/bots',
  ]) {
    failEndpoint = endpoint
    failError = Object.assign(new Error('temporary failure'), { status: 503 })
    const degraded = await registeredRoots('root', '/root')
    assert.ok(degraded.roots.includes(localWorkspace))
    assert.ok(degraded.roots.includes('/root'))
    if (endpoint.endsWith('session-tree')) assert.equal(degraded.roots.includes('/child'), false)
    if (endpoint.endsWith('workspaces')) assert.equal(degraded.roots.includes(catalogWorkspace), false)
    if (endpoint.endsWith('integrations')) assert.equal(degraded.worktreeRoot, null)
  }

  // Once upstream recovers, the very next call (at time === 0) fetches and caches full roots.
  failEndpoint = null
  const beforeRecoveryCalls = calls.length
  const recovered = await registeredRoots('root', '/root')
  assert.deepEqual(recovered.roots, ['/root', '/parent', '/child', catalogWorkspace, localWorkspace])
  assert.equal(recovered.worktreeRoot, worktrees)
  const afterRecoveryCalls = calls.length
  assert.ok(afterRecoveryCalls > beforeRecoveryCalls)
  assert.equal(await registeredRoots('root', '/root'), recovered)
  assert.equal(calls.length, afterRecoveryCalls)

  // 404 / older Bridge unsupported errors are treated as normal missing and DO cache for 15s.
  time += 15_000
  failEndpoint = '/api/v1/messaging/workbench/documents/session-tree'
  failError = Object.assign(new Error('unknown workbench document: session-tree'), { status: 404 })
  const legacyFirst = await registeredRoots('root', '/root')
  assert.deepEqual(legacyFirst.roots, ['/root', '/parent', catalogWorkspace, localWorkspace])
  const legacyCallCount = calls.length
  const legacyCached = await registeredRoots('root', '/root')
  assert.equal(legacyCached, legacyFirst)
  assert.equal(calls.length, legacyCallCount)
})

test('scopes cache refreshes LRU recency on hits and evicts least-recently-used entries past 256', async () => {
  const { registeredRoots, calls } = fixture()
  const treeCalls = () => calls.filter(path => path === 'workbench/documents/session-tree').length

  for (let i = 0; i < 256; i++) {
    await registeredRoots('s-' + i, '/cwd-' + i)
  }
  assert.equal(treeCalls(), 256)

  // Refresh s-0 so s-1 becomes the least-recently-used entry.
  await registeredRoots('s-0', '/cwd-0')
  assert.equal(treeCalls(), 256)

  // Inserting a 257th scope must evict s-1, keeping s-0 cached.
  await registeredRoots('s-256', '/cwd-256')
  assert.equal(treeCalls(), 257)

  await registeredRoots('s-0', '/cwd-0')
  assert.equal(treeCalls(), 257)

  await registeredRoots('s-1', '/cwd-1')
  assert.equal(treeCalls(), 258)
})

test('cold summary singleflight coalesces concurrent misses, isolates aborts, and skips cold partner descendants', async () => {
  const links = Object.fromEntries([
    ...Array.from({ length: 260 }, (_, i) => ['cold-' + i, { parent: 'root' }]),
    ['cold-grandchild', { parent: 'cold-0' }],
    ['live-after-260', { parent: 'root' }],
  ])
  const { previewSession, registeredRoots, reads, rows, live, services } = fixture({ partner: true, links })
  rows.set('shared', { cwd: '/shared-cwd' })
  rows.set('cold-grandchild', { cwd: '/cold-grandchild' })
  live.set('live-after-260', { header: { cwd: '/live-260' } })

  // 1) Concurrent misses coalesce into 1 stat; one waiter aborting does not cancel the survivor.
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const originalStat = services.sessionPersistence.stat
  services.sessionPersistence.stat = async (id, options) => {
    if (id === 'shared') {
      entered.resolve()
      await gate.promise
    }
    return originalStat(id, options)
  }
  const c1 = new AbortController(), c2 = new AbortController()
  const p1 = previewSession('shared', c1.signal)
  const p2 = previewSession('shared', c2.signal)
  await entered.promise
  c1.abort()
  await assert.rejects(p1, { name: 'AbortError' })
  gate.resolve()
  assert.deepEqual(await p2, { cwd: '/shared-cwd', parent: undefined, aliases: [] })
  assert.deepEqual(reads.filter(id => id === 'shared'), ['shared'])
  // Result was cached by surviving waiter.
  assert.deepEqual(await previewSession('shared'), { cwd: '/shared-cwd', parent: undefined, aliases: [] })
  assert.deepEqual(reads.filter(id => id === 'shared'), ['shared'])

  // 2) When all waiters abort, shared signal is aborted, pending is cleaned up, and result is not cached.
  rows.set('abort-all', { cwd: '/abort-all' })
  const allEntered = Promise.withResolvers(), allAborted = Promise.withResolvers()
  let statCalls = 0
  services.sessionPersistence.stat = async (id, options) => {
    if (id === 'abort-all') {
      statCalls++
      if (statCalls === 1) {
        allEntered.resolve()
        await new Promise(resolve => options.signal.addEventListener('abort', () => {
          allAborted.resolve()
          // Deliberately resolve even after abort to verify readCold refuses to cache aborted reads.
          resolve()
        }, { once: true }))
        return { header: { id, cwd: '/stale-aborted' } }
      }
    }
    return originalStat(id, options)
  }
  const a1 = new AbortController(), a2 = new AbortController()
  const w1 = previewSession('abort-all', a1.signal)
  const w2 = previewSession('abort-all', a2.signal)
  await allEntered.promise
  a1.abort()
  a2.abort()
  await assert.rejects(w1, { name: 'AbortError' })
  await assert.rejects(w2, { name: 'AbortError' })
  await allAborted.promise
  assert.equal(statCalls, 1)
  assert.deepEqual(await previewSession('abort-all'), { cwd: '/abort-all', parent: undefined, aliases: [] })
  assert.equal(statCalls, 2)
  services.sessionPersistence.stat = originalStat

  // 3) liveOnly returns null for cold sessions, and partner relative skips all 260 cold children without starving live-after-260.
  assert.equal(await previewSession('cold-0', undefined, true), null)
  assert.deepEqual(await previewSession('live-after-260', undefined, true), {
    cwd: '/live-260', parent: undefined, aliases: [],
  })
  reads.length = 0
  const relative = await registeredRoots('root', '/root')
  assert.deepEqual(relative.roots, ['/bot', '/root', '/parent', '/live-260'])
  assert.deepEqual(reads, ['root', 'parent'])
})

test('microtask access revocation between readCold resolution and caller resumption skips runtime admin fallback', async () => {
  const { services } = fixture()
  const adminCalls = []
  const scope = createPreviewWorkspaceScope(
    { sessions: services.sessions, get: key => services[key] },
    {
      async call(path) {
        adminCalls.push(path)
        if (path === '/api/v1/sessions/123') return { cwd: '/privileged-runtime', session_uuid: 'u-123' }
        if (path === '/api/v1/sessions/456') {
          allowed = false
          return { cwd: '/revoked-during-runtime-fetch', session_uuid: 'u-456' }
        }
        return {}
      },
    },
  )

  let allowed = true
  let statSettled = false
  const originalStat = services.sessionPersistence.stat
  services.sessionPersistence.stat = async (id, options) => {
    const res = await originalStat(id, options)
    if (id === '123') statSettled = true
    return res
  }
  let postStatChecks = 0
  services.remoteAccess.allows = ({ id }) => {
    if (!allowed) return false
    if (id === '123' && statSettled && ++postStatChecks === 2) {
      // Final check inside readCold still sees true, then revokes via microtask before readPreviewSession resumes.
      queueMicrotask(() => { allowed = false })
    }
    return true
  }

  assert.equal(await scope.previewSession('123'), null)
  assert.deepEqual(adminCalls, [])

  // Also verify revocation during runtime admin.call before building return object returns null without synthetic GUI alias.
  allowed = true
  services.remoteAccess.allows = () => allowed
  assert.equal(await scope.previewSession('456'), null)
  assert.deepEqual(adminCalls, ['/api/v1/sessions/456'])
})

test('registeredRoots enforces live remoteAccess across cache hits and in-flight singleflight requests', async () => {
  const { services } = fixture({ partner: true })
  const empty = { localPartner: false, worktreeRoot: null, roots: [] }
  let allowed = true
  services.remoteAccess.allows = ({ id }) => id !== 'root' || allowed

  const gate = Promise.withResolvers()
  let gated = false
  const scope = createPreviewWorkspaceScope(
    { sessions: services.sessions, get: key => services[key] },
    {
      async call(path) {
        const endpoint = path.replace('/api/v1/messaging/', '')
        if (gated && endpoint === 'workbench/documents/session-tree') await gate.promise
        if (endpoint === 'workbench/documents/session-tree') return { value: { links: {} } }
        if (endpoint === 'workbench/bots/owner?session_id=parent') return { bot_id: 'bot' }
        if (endpoint.startsWith('workbench/bots/owner?')) return {}
        if (endpoint === 'workbench/bots') return { bots: [{ id: 'bot', default_cwd: '/bot' }] }
        return {}
      },
    },
  )

  // 1) Cache hit while allowed, then immediate empty scope when switched to denied, and restored when allowed again.
  const first = await scope.registeredRoots('root', '/root')
  assert.deepEqual(first, { localPartner: true, worktreeRoot: null, roots: ['/bot', '/root', '/parent'] })

  allowed = false
  assert.deepEqual(await scope.registeredRoots('root', '/root'), empty)

  allowed = true
  assert.deepEqual(await scope.registeredRoots('root', '/root'), first)

  // 2) Concurrent singleflight started while allowed, revoked mid-flight: waiters get empty scope and cache is not poisoned.
  gated = true
  const w1 = scope.registeredRoots('root', '/another-cwd')
  const w2 = scope.registeredRoots('root', '/another-cwd')
  allowed = false
  gate.resolve()
  assert.deepEqual(await Promise.all([w1, w2]), [empty, empty])

  gated = false
  allowed = true
  assert.deepEqual(await scope.registeredRoots('root', '/another-cwd'), {
    localPartner: true, worktreeRoot: null, roots: ['/bot', '/root', '/parent'],
  })
})

test('transient cold summary stat failure marks scope degraded so next registeredRoots immediately retries', async () => {
  const { registeredRoots, reads, calls, rows, services } = fixture({ partner: true })
  rows.set('parent', { cwd: '/parent', parentSessionId: 'grandparent' })
  rows.set('grandparent', { cwd: '/grandparent' })
  const originalStat = services.sessionPersistence.stat
  let failParentOnce = true
  services.sessionPersistence.stat = async (id, options) => {
    if (id === 'parent' && failParentOnce) {
      failParentOnce = false
      reads.push(id)
      throw Object.assign(new Error('persistence busy'), { status: 503 })
    }
    return originalStat(id, options)
  }

  const degraded = await registeredRoots('root', '/root')
  assert.deepEqual(degraded, { localPartner: true, worktreeRoot: null, roots: ['/bot', '/root'] })
  assert.deepEqual(reads, ['root', 'parent'])

  // Without advancing the 15s clock, the next call immediately retries stat('parent') and resolves full lineage roots.
  const recovered = await registeredRoots('root', '/root')
  assert.deepEqual(recovered, { localPartner: true, worktreeRoot: null, roots: ['/bot', '/root', '/parent', '/grandparent'] })
  assert.deepEqual(reads, ['root', 'parent', 'parent', 'grandparent'])

  const treeCallsAfterRecovery = calls.filter(path => path === 'workbench/documents/session-tree').length
  assert.equal(await registeredRoots('root', '/root'), recovered)
  assert.equal(calls.filter(path => path === 'workbench/documents/session-tree').length, treeCallsAfterRecovery)
})
