import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectHosts, validateHost } from '../src/project-hosts.js'
import { searchSessions } from '../src/session-search.js'
import { NATIVE_SESSIONS_PATH, registerNativeSessionDirectory } from '../src/native-session-directory.js'

test('name discovery ranks exact titles, keeps ambiguous matches and never invents addresses', () => {
  const sessions = ['架构评审', '架构评审：远端', '架构评审', '其他会话'].map((title, i) => ({ title, address: { node_id: 'host.example', session_id: `session-${i}` } }))
  const result = searchSessions({ sessions }, '架构 评审')
  assert.deepEqual(result.sessions, [sessions[0], sessions[2], sessions[1]])
  assert.equal(searchSessions({ sessions }, 'session-0').sessions.length, 0)
  assert.equal(searchSessions({ sessions }, '不存在').sessions.length, 0)
  assert.equal(searchSessions({ sessions }, '   ').sessions.length, 4)
})
test('SSH host configuration rejects option injection and non-loopback dsh targets', () => {
  const valid = { name: 'Build', host: 'build.example', accessUrl: 'http://127.0.0.1:3080/?token=test-only' }
  assert.equal(validateHost(valid).remote_port, 3080)
  for (const patch of [{ host: '-oProxyCommand=bad' }, { host: 'x\ny' }, { port: 65536 }, { accessUrl: 'http://other.example/?token=x' }, { accessUrl: 'http://127.0.0.1/' }]) assert.throws(() => validateHost({ ...valid, ...patch }))
})
test('an unavailable SSH host cannot break the directory when GUI has saved remote sessions',async()=>{
 const registry={list:()=>[],archivedSessionIds:[],pinnedSessionIds:[]}
 const sessionController={list:async()=>({items:[]})}
 const ctx={get:key=>key==='workspaceRegistry'?registry:key==='sessionController'?sessionController:undefined,sessionController}
 const remoteTab={backend_key:'codex',session_id:'remote-thread',cwd:'/srv/project',title:'Remote helper',endpoint_id:{kind:'remote',id:'remote'}}
 const backendClient={call:async path=>path.endsWith('/session-index')?{revision:1,value:{gui:{tabs:[remoteTab]}}}:{tabs:[remoteTab],endpoints:[{id:'remote',ssh_host:'builder@build.example'}]}}
 const manager=new ProjectHosts(ctx,{backendClient})
 manager.hosts=[{id:'build',name:'Build',host:'build.example'}]
 manager.directoryCache.set('build',{checkedAt:Date.now(),status:'offline',error:'Connection unavailable'})
 try{const snapshot=await manager.directory();assert.equal(snapshot.hosts[1].status,'offline');assert.equal(snapshot.hosts[1].sessions[0].title,'Remote helper');assert.deepEqual(snapshot.hosts[1].workspaces,[])}finally{await manager.close()}
})
test('workspace catalog drops missing local directories without probing SSH paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-workspace-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const missing = join(root, 'removed-worktree'), file = join(root, 'file')
  await writeFile(file, '')
  const workspace = (id, path) => ({ id, title: id, path })
  const backendClient = { call: async path => {
    if (path.endsWith('/hosts')) return { local_node_id: 'local-node', hosts: [{ node_id: 'ssh-node', ssh_host: 'build.example' }] }
    if (path.endsWith('=local-node')) return { workspaces: [
      workspace('project', root), workspace('stale', missing), workspace('file', file),
    ] }
    assert.ok(path.endsWith('=ssh-node'))
    return { workspaces: [workspace('remote', missing)] }
  } }
  const manager = new ProjectHosts({}, { backendClient })
  manager.load = async () => { manager.hosts = [{ name: 'Build', host: 'build.example' }] }
  const [local, remote] = await manager.workspaceCatalog()
  assert.deepEqual(local.workspaces, [{ id: 'project', name: 'project', path: root }])
  assert.deepEqual(remote.workspaces, [{ id: 'remote', name: 'remote', path: missing }])
})

test('SSH settings edits retain private credentials, persist changes, and protect the active host', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kode-ssh-settings-'))
  const file = join(directory, 'hosts.json'), manager = new ProjectHosts({}, { projectHostsFile: file })
  let current = 'local'
  const server = createServer((req, res) => manager.handle(req, res, current))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); server.close(); await manager.close(); await rm(directory, { recursive: true, force: true }) })
  const post = async input => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    return { status: response.status, body: await response.json() }
  }
  const created = await post({ action: 'save', name: 'Build', host: 'build.example', accessUrl: 'http://127.0.0.1:3080/?token=private-secret', configFile: '/example/ssh.conf' })
  assert.equal(created.status, 200)
  const id = created.body.id
  const edited = await post({ action: 'save', id, name: 'Renamed', host: 'build.example', port: 2222, accessUrl: '' })
  assert.equal(edited.status, 200)
  assert.doesNotMatch(JSON.stringify(edited.body), /private-secret|config_file/)
  const [saved] = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.name, 'Renamed'); assert.equal(saved.port, 2222)
  assert.equal(saved.token, 'private-secret'); assert.equal(saved.config_file, '/example/ssh.conf')
  current = id
  assert.equal((await post({ action: 'delete', id })).status, 400)
  assert.equal((await post({ action: 'save', id, name: 'Blocked', host: 'build.example' })).status, 400)
  current = 'local'
  assert.equal((await post({ action: 'delete', id })).status, 200)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [])
})
for (const code of ['ECONNRESET', 'ECONNREFUSED']) {
  test(`SSH portal recovers after ${code} and survives client cancellation`, { timeout: 5000 }, async t => {
    const warnings = [], invalidations = [], opened = [], closed = []
    const manager = new ProjectHosts({
      logger: { warn: (_message, details) => warnings.push(details) },
      emit: event => invalidations.push(event),
    }, {}, async (_command, host) => {
      const upstream = createServer((req, res) => {
        const path = new URL(req.url, 'http://localhost').pathname
        if (path === '/') { res.writeHead(303, { 'set-cookie': 'upstream=test' }); res.end(); return }
        if (path === '/cancel') { upstream.emit('in-flight', req.socket); return }
        if (path === '/api/session/prompt') { upstream.prompts++; req.socket.destroy(); return }
        res.end('{}')
      })
      upstream.prompts = 0
      upstream.listen(0, '127.0.0.1')
      await once(upstream, 'listening')
      opened.push(upstream)
      return {
        url: `http://127.0.0.1:${upstream.address().port}`,
        close: async () => {
          closed.push(host.id)
          upstream.closeAllConnections()
          upstream.close()
        },
      }
    })
    t.after(() => manager.close())
    manager.hosts = ['build', 'other'].map(id => ({ id, name: id, host: 'test.example', token: 'test' }))
    const gateway = createServer((req, res) => manager.connect('build').then(portal => portal.forward(req, res)))
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    t.after(() => { gateway.closeAllConnections(); gateway.close() })
    const origin = `http://127.0.0.1:${gateway.address().port}`
    const portal = await manager.connect('build')
    const other = await manager.connect('other')
    const upstream = opened[0]
    manager.directoryCache.set('build', { status: 'online' })
    manager.directoryCache.set('other', { status: 'online' })

    const inFlight = once(upstream, 'in-flight')
    const request = httpRequest(origin + '/cancel')
    request.on('error', () => {})
    request.end()
    const [target] = await inFlight
    const disconnected = once(target, 'close')
    request.destroy()
    await disconnected
    assert.equal(await manager.connect('build'), portal)
    assert.equal(warnings.filter(row => row?.pathname === '/cancel').length, 0)
    assert.deepEqual(invalidations, [])

    if (code === 'ECONNREFUSED') {
      upstream.closeAllConnections()
      await new Promise(resolve => upstream.close(resolve))
    }
    const response = await fetch(origin + '/api/session/prompt?token=secret-query', { method: 'POST', body: '{}' })
    assert.equal(response.status, 502)
    assert.equal(await response.text(), 'SSH 连接已断开，请重新连接。')
    const warning = warnings.find(row => row?.pathname === '/api/session/prompt')
    assert.equal(warning?.hostId, 'build')
    assert.equal(warning?.code, code)
    assert.equal(typeof warning?.message, 'string')
    assert.doesNotMatch(JSON.stringify(warning), /secret-query/)
    assert.deepEqual(closed, ['build'])
    assert.deepEqual(invalidations, ['kode/directory-invalidated'])
    assert.equal(manager.directoryCache.get('build').status, 'offline')
    assert.equal(manager.directoryCache.get('other').status, 'online')
    assert.equal(await manager.connect('other'), other)
    assert.equal(opened.length, 2)
    assert.equal(upstream.prompts, code === 'ECONNRESET' ? 1 : 0)
    assert.notEqual(await manager.connect('build'), portal)
    assert.equal(opened.length, 3)
  })
}

test('SSH portal isolates authentication, preserves streams, rejects CSRF, and closes owned tunnel', async t => {
  const upstreamRequests = []
  let delegationReady = false
  const profile = { id: 'remote-codex', type: 'codex', name: 'Remote Codex' }
  const runtime = { profiles: { list: () => [profile] }, hasRuntime: () => true, adapter: { listSessions: async () => ({
    supported: true, sessions: [{ sessionId: 'remote-native', title: 'SSH work', cwd: '/srv/project' }],
  }) } }
  const nativeRoute = registerNativeSessionDirectory({
    connection: { admit: req => ({ peer: { principal: { kind: req.headers.cookie === 'upstream=owner' ? 'owner' : 'viewer' } } }) },
    webServer: { register: route => route }, get: key => key === 'kodeAgents' ? runtime : undefined,
  }, {})
  const upstream = createServer(async (req, res) => {
    upstreamRequests.push({ url: req.url, cookie: req.headers.cookie, origin: req.headers.origin })
    if (req.url === '/?token=upstream-secret') { res.writeHead(303, { 'set-cookie': 'upstream=owner; HttpOnly', location: './' }); res.end(); return }
    if (new URL(req.url, 'http://localhost').pathname === NATIVE_SESSIONS_PATH) return nativeRoute.handler(req, res)
    if (req.headers.cookie !== 'upstream=owner') { res.writeHead(401); res.end(); return }
    if (req.url === '/api/kode/project-hosts') { res.end(JSON.stringify(delegationReady ? { delegationRolesSupported: true } : {})); return }
    if (req.url === '/api/kode/session-create') {
      let raw = ''; for await (const chunk of req) raw += chunk
      upstreamRequests.at(-1).body = JSON.parse(raw)
      res.end(JSON.stringify({ address: { node_id: 'remote', session_id: 'created' } })); return
    }
    if (req.url === '/api/kode/model-usage?period=today') { res.end('{"period":"today","totals":{"total_tokens":10}}'); return }
    if (req.url === '/api/kode/host-directory') {
      let body=''; for await (const chunk of req) body+=chunk
      upstreamRequests.at(-1).body=JSON.parse(body)
      res.writeHead(200,{'content-type':'application/json'});res.end('{}');return
    }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.write('remote:'); req.pipe(res)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  let closed = 0, calls = 0
  const manager = new ProjectHosts({}, {}, async () => { calls++; return { url: `http://127.0.0.1:${upstream.address().port}`, close: async () => { closed++ } } })
  manager.hosts = [{ id: 'build', name: 'Build', host: 'build.example', token: 'upstream-secret' }]
  t.after(() => manager.close())
  const [portal, same] = await Promise.all([manager.connect('build'), manager.connect('build')])
  assert.equal(portal, same); assert.equal(calls, 1)
  await assert.rejects(portal.createSession({ role_id: 'review' }), /更新远端/)
  assert.ok(!upstreamRequests.some(req => req.url === '/api/kode/session-create'))
  assert.deepEqual(await portal.usage(new URLSearchParams({ period: 'today' })), { period: 'today', totals: { total_tokens: 10 } })
  assert.equal(upstreamRequests.at(-1).cookie, 'upstream=owner')
  assert.equal((await fetch(portal.origin)).status, 401)
  portal.tickets.set('one-use', Date.now() + 10000)
  const login = await fetch(`${portal.origin}/?kode_ticket=one-use`, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie()[0].split(';')[0]
  assert.equal(login.status, 303)
  assert.doesNotMatch(cookie, /upstream-secret|upstream=owner/)
  assert.equal((await fetch(`${portal.origin}/?kode_ticket=one-use`)).status, 401)
  const options = { method: 'POST', headers: { cookie, origin: portal.origin }, body: 'terminal-input' }
  const result = await fetch(`${portal.origin}/api/terminal`, options)
  assert.equal(await result.text(), 'remote:terminal-input')
  assert.equal(upstreamRequests.at(-1).cookie, 'upstream=owner')
  assert.equal((await fetch(`${portal.origin}/api/terminal`, { ...options, headers: { cookie, origin: 'http://evil.example' } })).status, 401)
  const directory = await (await fetch(`${portal.origin}/api/kode/project-hosts`, { headers: { cookie } })).json()
  assert.equal(directory.current, 'build'); assert.doesNotMatch(JSON.stringify(directory), /upstream-secret/)
  await portal.operation({operation:'archive-session',args:{sessionId:'saved:local-alias'},nativeSession:{backend_key:'builtin-dsh',session_id:'original-thread'}})
  assert.deepEqual(upstreamRequests.at(-1).body,{operation:'archive-session',args:{sessionId:'saved:local-alias'},nativeSession:{backend_key:'builtin-dsh',session_id:'original-thread'}})
  const listPath = `${NATIVE_SESSIONS_PATH}?profile_id=${profile.id}`
  assert.equal((await fetch(`http://127.0.0.1:${upstream.address().port}${listPath}`)).status, 403)
  const sources = await (await fetch(portal.origin + listPath, { headers: { cookie } })).json()
  assert.deepEqual(sources.sessions.map(row => [row.nativeThreadId, row.title]), [['remote-native', 'SSH work']])
  const forged = await fetch(portal.origin + NATIVE_SESSIONS_PATH, { method: 'POST', headers: { cookie, origin: portal.origin, 'content-type': 'application/json' }, body: JSON.stringify({ selection: 'not-listed' }) })
  assert.equal(forged.status, 400)
  await manager.disconnect('build'); assert.equal(closed, 1)
  delegationReady = true
  const upgraded = await manager.connect('build')
  const delegated = { role_id: 'review', title: 'MR-Review', task: 'Review', idempotency_key: 'one', requester: 'local/agent',
    delegationRoute: { id: 'review', profileId: 'remote-codex', model: 'chosen', reasoningEffort: 'high' } }
  assert.deepEqual(await upgraded.createSession(delegated), { address: { node_id: 'remote', session_id: 'created' } })
  assert.deepEqual(upstreamRequests.at(-1).body, delegated)
  assert.equal(upstreamRequests.at(-1).cookie, 'upstream=owner')
})

test('an unpaired SSH portal allows history and existing prompts but rejects new Agent launches', async t => {
  const forwarded = []
  let owner = null
  const upstream = createServer(async (req, res) => {
    if (req.url === '/?token=fixture-token') return res.writeHead(303, { 'set-cookie': 'fixture=owner', location: '/' }).end()
    assert.equal(req.headers.cookie, 'fixture=owner')
    if (req.url === '/api/kode/project-hosts') return res.end(JSON.stringify({ agentAuthorityNodeId: owner }))
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/api/kode/runtimes') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: directory_changed\ndata: {"revision":1}\n\n')
      return
    }
    if (url.pathname === NATIVE_SESSIONS_PATH) {
      const sessionId = url.searchParams.get('summary')
      return res.end(JSON.stringify({ summary: { sessionId, blank: sessionId !== 'existing' } }))
    }
    const body = req.method === 'POST' ? JSON.parse(Buffer.concat(await Array.fromAsync(req))) : undefined
    forwarded.push({ path: url.pathname, body })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const manager = new ProjectHosts({}, { sharedBackendState: true, backendNodeId: 'desktop' },
    async () => ({ url: `http://127.0.0.1:${upstream.address().port}`, close() {} }))
  manager.hosts = [{ id: 'worker', host: 'worker.example', token: 'fixture-token' }]
  t.after(() => manager.close())
  async function connect() {
    const portal = await manager.connect('worker')
    portal.tickets.set('test-ticket', Date.now() + 10000)
    const login = await fetch(`${portal.origin}/?kode_ticket=test-ticket`, { redirect: 'manual' })
    const cookie = login.headers.getSetCookie()[0].split(';')[0]
    return (path, body) => fetch(portal.origin + path, {
      headers: { cookie, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  }
  const call = await connect()
  const prompt = sessionId => ({ type: 'client-request', method: 'session/prompt', rpcId: 'fixture', payload: { args: { request: { sessionId } } } })
  assert.equal((await call('/api/kode/agents')).status, 409)
  assert.equal((await call('/api/kode/agents', { action: 'set-default', profileId: 'retired' })).status, 409)
  assert.equal((await call('/api/kode/session-create', { task: 'new' })).status, 409)
  const refused = await (await call('/api/session/prompt', prompt('blank'))).json()
  assert.equal(refused.result.error.code, 'gateway/bad-request')
  assert.match(refused.result.error.message, /重新配对/)
  assert.deepEqual(forwarded, [])
  assert.equal((await call('/api/kode/agents?session_id=existing')).status, 200)
  assert.deepEqual(await (await call('/api/session/prompt', prompt('existing'))).json(), { ok: true })
  assert.deepEqual(forwarded.at(-1).body, prompt('existing'))
  await manager.disconnect('worker')
  owner = 'desktop'
  const paired = await connect()
  assert.deepEqual(await (await paired('/api/session/prompt', prompt('blank'))).json(), { ok: true })
})
