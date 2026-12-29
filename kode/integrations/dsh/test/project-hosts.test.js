import test from 'node:test'
import assert from 'node:assert/strict'
import { Agent, createServer, globalAgent, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectHosts, validateHost, warnTransport } from '../src/project-hosts.js'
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

test('WS upgrade uses portal private agent, cleans up pre-101 client disconnects and portal close, and evicts zombie portals on connection error', { timeout: 5000 }, async t => {
  const warnings = [], invalidations = [], closedTunnels = []
  let holdUpgrade = false
  const heldUpgrades = []
  const liveTargets = new Set()

  const manager = new ProjectHosts({
    logger: { warn: (_msg, details) => warnings.push(details) },
    emit: event => invalidations.push(event),
  }, {}, async (_command, host) => {
    const upstreamSockets = new Set()
    const upstream = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname
      if (path === '/') { res.writeHead(303, { 'set-cookie': 'upstream=ws-owner' }); res.end(); return }
      res.end('{}')
    })
    upstream.on('connection', socket => {
      upstreamSockets.add(socket)
      socket.once('close', () => upstreamSockets.delete(socket))
    })
    upstream.on('upgrade', (req, socket) => {
      socket.on('error', () => {})
      if (holdUpgrade) {
        socket.once('end', () => socket.destroy())
        socket.resume()
        heldUpgrades.push(socket)
        upstream.emit('held-upgrade', socket)
        return
      }
      liveTargets.add(socket)
      socket.once('close', () => liveTargets.delete(socket))
      const accept = createHash('sha1')
        .update((req.headers['sec-websocket-key'] ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      socket.pipe(socket)
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    return {
      upstream,
      url: `http://127.0.0.1:${upstream.address().port}`,
      close: async () => {
        closedTunnels.push(host.id)
        const closing = new Promise(resolve => upstream.close(() => resolve()))
        upstream.closeAllConnections()
        for (const s of [...upstreamSockets]) s.destroy()
        await closing
      },
    }
  })
  t.after(() => manager.close())
  manager.hosts = [{ id: 'ws-host', name: 'WS Host', host: 'ws.example', token: 'secret' }]

  const gateway = createServer((req, res) => manager.connect('ws-host').then(portal => portal.forward(req, res)))
  gateway.on('upgrade', (req, socket, head) => {
    manager.connect('ws-host').then(portal => portal.upgrade(req, socket, head)).catch(() => socket.destroy())
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => { gateway.closeAllConnections(); gateway.close() })

  const gatewayPort = gateway.address().port
  const portal1 = await manager.connect('ws-host')
  manager.directoryCache.set('ws-host', { status: 'online' })

  // 1. Verify forward() and upgrade() share the portal's private non-keepAlive Agent (never globalAgent).
  const recordedAgents = []
  const origAddRequest = Agent.prototype.addRequest
  Agent.prototype.addRequest = function addRequestSpy(...args) {
    recordedAgents.push({ agent: this, path: args[0]?.path })
    return origAddRequest.apply(this, args)
  }
  t.after(() => { Agent.prototype.addRequest = origAddRequest })

  const httpRes = await fetch(`http://127.0.0.1:${gatewayPort}/api/ping`)
  assert.equal(httpRes.status, 200)

  const wsUrl = `ws://127.0.0.1:${gatewayPort}/api/remote.mux?token=ws-query-secret`
  const ws = new WebSocket(wsUrl)
  await once(ws, 'open')

  const forwardEntry = recordedAgents.find(entry => entry.path === '/api/ping')
  const upgradeEntry = recordedAgents.find(entry => entry.path?.startsWith('/api/remote.mux'))
  assert.ok(forwardEntry && upgradeEntry, 'both HTTP forward and WS upgrade must use an http.Agent')
  assert.notEqual(upgradeEntry.agent, globalAgent, 'WS upgrade must not use globalAgent')
  assert.equal(upgradeEntry.agent, forwardEntry.agent, 'WS upgrade must reuse the portal private agent')
  assert.equal(upgradeEntry.agent.keepAlive, false)

  // 2. Client disconnecting BEFORE 101 destroys the upstream upgrade socket without evicting the portal.
  holdUpgrade = true
  heldUpgrades.length = 0
  const rawClient = netConnect(gatewayPort, '127.0.0.1', () => {
    rawClient.write(
      'GET /api/remote.mux HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${gatewayPort}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n',
    )
  })
  rawClient.on('error', () => {})
  while (!heldUpgrades.length) await new Promise(resolve => setTimeout(resolve, 5))
  const heldUpstreamSocket = heldUpgrades[0]
  const upstreamClosed = once(heldUpstreamSocket, 'close')
  rawClient.destroy()
  await upstreamClosed
  assert.equal(await manager.connect('ws-host'), portal1, 'client pre-101 disconnect must not evict healthy portal')
  assert.equal(warnings.length, 0)

  // 3. Pending upgrade request and established 101 target socket are destroyed when portal closes,
  // and connection errors during WS upgrade immediately evict zombie portal.
  heldUpgrades.length = 0
  const pendingClient = netConnect(gatewayPort, '127.0.0.1', () => {
    pendingClient.write(
      'GET /api/pending-ws HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${gatewayPort}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n',
    )
  })
  pendingClient.on('error', () => {})
  while (!heldUpgrades.length) await new Promise(resolve => setTimeout(resolve, 5))
  const pendingUpstreamSocket = heldUpgrades[0]
  assert.equal(liveTargets.size, 1, 'established ws target socket is active')

  holdUpgrade = false
  const liveTargetClosed = once([...liveTargets][0], 'close')
  const pendingUpstreamClosed = once(pendingUpstreamSocket, 'close')
  ws.close()
  await portal1.close()
  await Promise.all([liveTargetClosed, pendingUpstreamClosed])
  pendingClient.destroy()

  // Reconnect a fresh portal2 whose upstream dies without notifying manager, then verify WS upgrade ECONNREFUSED evicts it immediately.
  let portal2Upstream
  const manager2 = new ProjectHosts({
    logger: { warn: (_msg, details) => warnings.push(details) },
    emit: event => invalidations.push(event),
  }, {}, async (_command, host) => {
    const upstream = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname
      if (path === '/') { res.writeHead(303, { 'set-cookie': 'upstream=ws2' }); res.end(); return }
      res.end('{}')
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    portal2Upstream = upstream
    return {
      url: `http://127.0.0.1:${upstream.address().port}`,
      close: async () => {
        closedTunnels.push(`m2:${host.id}`)
        upstream.closeAllConnections()
        upstream.close()
      },
    }
  })
  t.after(() => manager2.close())
  manager2.hosts = [{ id: 'zombie', name: 'Zombie', host: 'zombie.example', token: 'secret' }]

  const wsGateway2 = createServer()
  wsGateway2.on('upgrade', (req, socket, head) => {
    manager2.connect('zombie').then(p => p.upgrade(req, socket, head)).catch(() => socket.destroy())
  })
  wsGateway2.listen(0, '127.0.0.1')
  await once(wsGateway2, 'listening')
  t.after(() => { wsGateway2.closeAllConnections(); wsGateway2.close() })

  const zombiePortal = await manager2.connect('zombie')
  manager2.directoryCache.set('zombie', { status: 'online' })
  const closingPortal2Upstream = new Promise(resolve => portal2Upstream.close(() => resolve()))
  portal2Upstream.closeAllConnections()
  await closingPortal2Upstream

  warnings.length = 0
  invalidations.length = 0
  const failingWs = new WebSocket(`ws://127.0.0.1:${wsGateway2.address().port}/api/remote.mux?token=secret-ws-tok`)
  await once(failingWs, 'error')
  while (manager2.closingPortals.size > 0) await new Promise(resolve => setTimeout(resolve, 5))

  assert.equal(manager2.portals.has('zombie'), false, 'zombie portal must be evicted immediately on WS upgrade ECONNREFUSED')
  assert.equal(manager2.directoryCache.get('zombie')?.status, 'offline')
  assert.ok(closedTunnels.includes('m2:zombie'))
  assert.ok(invalidations.includes('kode/directory-invalidated'))
  const wsWarn = warnings.find(w => w?.hostId === 'zombie')
  assert.equal(wsWarn?.pathname, '/api/remote.mux')
  assert.equal(wsWarn?.code, 'ECONNREFUSED')
  assert.doesNotMatch(JSON.stringify(wsWarn), /secret-ws-tok/)

  const recoveredPortal = await manager2.connect('zombie')
  assert.notEqual(recoveredPortal, zombiePortal)
})

test('concurrent portal failures close old portal once without closing new portal, and disconnect/close await closingPortals', { timeout: 5000 }, async t => {
  const closeCounts = new Map()
  const closeGates = new Map()
  let generation = 0

  const manager = new ProjectHosts({}, {}, async () => {
    const gen = ++generation
    const gate = Promise.withResolvers()
    closeGates.set(gen, gate)
    closeCounts.set(gen, 0)

    const upstream = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname
      if (path === '/') { res.writeHead(303, { 'set-cookie': `upstream=g${gen}` }); res.end(); return }
      if (path === '/api/fail') { req.socket.destroy(); return }
      res.end(JSON.stringify({ gen }))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    return {
      url: `http://127.0.0.1:${upstream.address().port}`,
      close: async () => {
        closeCounts.set(gen, (closeCounts.get(gen) ?? 0) + 1)
        await gate.promise
        upstream.closeAllConnections()
        await new Promise(resolve => upstream.close(() => resolve()))
      },
    }
  })
  t.after(async () => {
    for (const gate of closeGates.values()) gate.resolve()
    await manager.close()
  })
  manager.hosts = [{ id: 'build', name: 'Build', host: 'build.example', token: 'tok' }]

  const portal1 = await manager.connect('build')
  const gateway = createServer((req, res) => portal1.forward(req, res))
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  const origin = `http://127.0.0.1:${gateway.address().port}`

  // Fire 3 concurrent failing requests against portal1; after eviction starts, connect portal2 while portal1 is still closing.
  const [r1, r2] = await Promise.all([
    fetch(`${origin}/api/fail`),
    fetch(`${origin}/api/fail`),
  ])
  assert.equal(r1.status, 502)
  assert.equal(r2.status, 502)
  await r1.text()
  await r2.text()

  assert.equal(manager.closingPortals.has('build'), true, 'evicted portal1 must be tracked in closingPortals while tunnel.close() is pending')

  const portal2 = await manager.connect('build')
  assert.notEqual(portal2, portal1)
  assert.equal(manager.portals.get('build'), portal2)

  // Another late failure on stale portal1 must neither re-close portal1 nor evict/close portal2.
  const r3 = await fetch(`${origin}/api/fail`)
  assert.equal(r3.status, 502)
  await r3.text()
  assert.equal(closeCounts.get(1), 1, 'portal1 tunnel.close() must only be invoked once across concurrent failures')
  assert.equal(closeCounts.get(2), 0, 'new portal2 must not be closed by stale portal1 failures')
  assert.equal(manager.portals.get('build'), portal2)

  // disconnect('build') must wait for BOTH portal2.close() AND portal1's still-pending closingPortals entry.
  let disconnectFinished = false
  const disconnecting = manager.disconnect('build').then(() => { disconnectFinished = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(disconnectFinished, false, 'disconnect() must wait for pending closingPortals')

  closeGates.get(2).resolve()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(disconnectFinished, false, 'disconnect() must still wait for evicted portal1 in closingPortals')

  closeGates.get(1).resolve()
  await disconnecting
  assert.equal(disconnectFinished, true)
  assert.equal(manager.closingPortals.size, 0)

  // Also verify manager.close() awaits closingPortals when no active entry remains in this.portals.
  const portal3 = await manager.connect('build')
  const gateway3 = createServer((req, res) => portal3.forward(req, res))
  gateway3.listen(0, '127.0.0.1')
  await once(gateway3, 'listening')
  t.after(() => { gateway3.closeAllConnections(); gateway3.close() })

  const r4 = await fetch(`http://127.0.0.1:${gateway3.address().port}/api/fail`)
  await r4.text()
  assert.equal(manager.portals.has('build'), false)
  assert.equal(manager.closingPortals.has('build'), true)

  let managerClosed = false
  const closingManager = manager.close().then(() => { managerClosed = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(managerClosed, false, 'manager.close() must await closingPortals')
  closeGates.get(3).resolve()
  await closingManager
  assert.equal(managerClosed, true)
  assert.equal(manager.closingPortals.size, 0)
})

test('warnTransport redacts Authorization, Bearer, Cookie, camelCase apiKey/tokens, ssh://user:pass@, bare user:pass@, and CRLF', () => {
  const logged = []
  const logger = { warn: (msg, meta) => logged.push({ msg, meta }) }
  const err = Object.assign(
    new Error([
      'proxy error to ssh://alice:hunter2@host.example:22 and user:proxyPass@proxy.example:8080',
      'Authorization: Token tok_secret_111',
      'Proxy-Authorization: Digest username=bob, realm=r, response=deadbeef999',
      'bearer raw_bearer_222',
      'Cookie: sid=cookie_secret_333; theme=dark',
      'apiKey=ak_secret_444 {"accessToken":"at_secret_555","clientSecret":"cs_secret_666"}',
    ].join('\r\n')),
    { code: 'ECONNREFUSED\r\ninjected' },
  )

  warnTransport(
    logger,
    'host-1?token=host_secret_777',
    '/api/session/prompt?apiKey=query_secret_888#frag',
    err,
  )

  assert.equal(logged.length, 1)
  assert.equal(logged[0].msg, 'Kode SSH transport failed')
  assert.equal(logged[0].meta.pathname, '/api/session/prompt')
  assert.equal(logged[0].meta.code, 'ECONNREFUSED injected')

  const serialized = JSON.stringify(logged[0].meta)
  assert.ok(!/\\r|\\n/.test(logged[0].meta.message))
  for (const secret of [
    'hunter2',
    'proxyPass',
    'tok_secret_111',
    'deadbeef999',
    'raw_bearer_222',
    'cookie_secret_333',
    'ak_secret_444',
    'at_secret_555',
    'cs_secret_666',
    'host_secret_777',
    'query_secret_888',
  ]) {
    assert.ok(!serialized.includes(secret), `warnTransport leaked secret: ${secret}`)
  }
  assert.ok(logged[0].meta.message.includes('ssh://alice:[REDACTED]@host.example:22'))
  assert.ok(logged[0].meta.message.includes('user:[REDACTED]@proxy.example:8080'))
})

test('directory() re-marks host dirty and emits invalidation on portal identity mismatch so UI recovers from offline', async () => {
  const registry = { list: () => [], archivedSessionIds: [], pinnedSessionIds: [] }
  const sessionController = { list: async () => ({ items: [] }) }
  const events = []
  const ctx = {
    get: key => key === 'workspaceRegistry' ? registry : key === 'sessionController' ? sessionController : undefined,
    sessionController,
    emit: name => events.push(name),
  }

  for (const outcome of ['reject', 'resolve-stale']) {
    events.length = 0
    const manager = new ProjectHosts(ctx, {})
    manager.hosts = [{ id: 'build', name: 'Build', host: 'build.example', token: 't' }]

    const portal1Dir = Promise.withResolvers()
    const portal1 = {
      directory: () => portal1Dir.promise,
      close: async () => {},
    }
    const portal2 = {
      directory: async () => ({
        workspaces: [{ id: 'ws-live', name: 'Live', path: '/srv/live', sessionIds: [] }],
        sessions: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      }),
      close: async () => {},
    }

    manager.portals.set('build', portal1)
    await manager.directory()
    assert.equal(manager.directoryJobs.has('build'), true)

    // Simulate portal1 eviction (setting cache offline) followed by reconnect to portal2 while portal1.directory() is still running.
    manager.directoryCache.set('build', { checkedAt: Date.now(), status: 'offline', error: 'SSH disconnected' })
    manager.portals.set('build', portal2)

    const inFlightJob = manager.directoryJobs.get('build')
    if (outcome === 'reject') portal1Dir.reject(new Error('stale tunnel closed'))
    else portal1Dir.resolve({ workspaces: [{ id: 'ws-stale', name: 'Stale', path: '/srv/stale', sessionIds: [] }], sessions: [] })

    await inFlightJob
    assert.equal(manager.dirtyDirectories.has('build'), true, `${outcome}: mismatched job must re-add host to dirtyDirectories when new portal exists`)
    assert.ok(events.includes('kode/directory-invalidated'))

    // Next directory() read (triggered by invalidation) must refresh via portal2 and transition status to 'online'.
    await manager.directory()
    await manager.directoryJobs.get('build')
    const snapshot = await manager.directory()
    assert.equal(snapshot.hosts[1].status, 'online', `${outcome}: host must recover to online instead of staying offline`)
    assert.equal(snapshot.hosts[1].workspaces[0]?.id, 'ws-live')

    manager.portals.clear()
    await manager.close()
  }
})

test('a host registry read started before a write cannot publish its snapshot or TTL', async () => {
  const manager = new ProjectHosts({}, { backendClient: {} })
  const stale = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  let reads = 0
  manager.unified.read = () => (++reads === 1 ? stale.promise : fresh.promise)
  const read = manager.load({ cached: true })
  manager.invalidateHosts()
  const writeRefresh = manager.load()
  assert.equal(reads, 1)
  stale.resolve([{ id: 'stale' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 2)
  assert.deepEqual(manager.hosts, [])
  assert.equal(manager.hostsLoadedUntil, 0)
  fresh.resolve([{ id: 'fresh' }])
  await Promise.all([read, writeRefresh])
  await manager.load({ cached: true })
  assert.deepEqual(manager.hosts, [{ id: 'fresh' }])
  assert.equal(reads, 2)
})
