/** Exercise the controller/worker link over real WebSockets and the worker's launch APIs. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestSession } from './session-fixture.js'

import { BackendClient } from '../src/backend-client.js'
import { BackendAgentProfiles } from '../src/backend-state.js'
import { registerAgentApi } from '../src/agent-api.js'
import { installInitialAgentSelection } from '../src/agent-initial-selection.js'
import { RuntimeBridge } from '../src/runtime-bridge.js'
import { installSessionCreator } from '../src/session-create.js'

const binary = process.env.KODE_TEST_BACKEND_BINARY
const workbench = '/api/v1/messaging/workbench'
const registry = `${workbench}/documents/agents`
const fixturePath = new URL('./fixture-codex-server.js', import.meta.url)
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

async function startNode(root, id, path) {
  await mkdir(root, { recursive: true })
  const token = randomBytes(32).toString('hex')
  const tokenFile = join(root, 'token'), config = join(root, 'backend.json')
  const guiState = join(root, 'gui.json'), cliConfig = join(root, 'config.toml')
  await mkdir(join(root, '.codex'), { recursive: true })
  await writeFile(tokenFile, token, { mode: 0o600 })
  await writeFile(config, JSON.stringify({ node_id: id, database: join(root, 'backend.sqlite'), peers: [] }))
  // The controlling Kode backend resolves "automatic" to this key. The worker
  // has a deliberately different default in its own legacy configuration.
  await writeFile(cliConfig, `default_backend = "${id === 'controller' ? 'shared-a' : 'worker-old'}"\n`)
  await writeFile(guiState, JSON.stringify({ config_path: cliConfig }))
  const child = spawn(binary, ['--kode-workbench-server', '--config', config, '--token-file', tokenFile, '--bind', '127.0.0.1:0'], {
    env: { ...process.env, HOME: root, PATH: path, CODEX_HOME: join(root, '.codex'),
      KODE_GUI_STATE_PATH: guiState, KODE_CLOUD_SYNC_CONFIG: join(root, 'cloud.json'),
      KODE_MEMORY_ROOT: join(root, 'memory'), KODE_AGENT_HUB_HOME: join(root, 'hub'),
      KODE_WORKBENCH_CONNECTION: join(root, 'connection.json'), KODE_FIXTURE_THREAD: `fixture-${id}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-2048) })
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGINT')
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    try { await closed } finally { clearTimeout(force) }
  }
  let url
  const lines = createInterface({ input: child.stdout })
  const timeout = setTimeout(() => lines.close(), 12000)
  try {
    for await (const line of lines) {
      const match = /^kode-session-server \S+ (127\.0\.0\.1:\d+)$/.exec(line)
      if (match) { url = `http://${match[1]}`; break }
    }
    assert.ok(url, `fixture backend ${id} did not listen: ${stderr}`)
  } catch (error) { await stop(); throw error } finally { clearTimeout(timeout) }
  child.stdout.resume()
  const client = new BackendClient(url, token)
  const http = (path, body) => fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12000),
  })
  return { client, http, stop, url }
}

function sessionFixture(cwd, profiles) {
  const agents = new Map(), received = []
  const workspace = { id: 'fixture-workspace', path: cwd, title: 'Fixture workspace' }
  const services = {
    agents,
    workspaceRegistry: { get: () => workspace, list: () => [workspace], resolveByPath: async () => workspace },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  }
  const controller = services.sessionController = {
    create: async ({ sessionId }) => {
      const session = createTestSession(sessionId, [], { ...createTestSession(sessionId).header, cwd })
      const agent = { id: sessionId, isKodeNativeAgent: true, status: 'idle', session,
        ctx: { sessions: { flush: async () => {} }, parallel: async () => {} },
        selectModel(route) { this.options = route; return { selected: route } },
        followup(input) { received.push({ id: this.id, input, selection: this.options }) },
      }
      agents.set(sessionId, agent); return { sessionId }
    },
    list: async () => ({ items: [...agents.values()].map(agent => ({ sessionId: agent.id, cwd, title: agent.title, blank: !received.some(row => row.id === agent.id) })) }),
    resolveAgent: async id => ({ agent: agents.get(id) }),
    rename: async ({ sessionId, title }) => { agents.get(sessionId).title = title },
    inspect: async () => ({ events: [] }),
    commands: { prompt: async request => { agents.get(request.sessionId).followup(request); return { accepted: true } } },
    // As in DSH's gateway, capture the decorated method before plugin startup.
    prompt(request) { return this.commands.prompt(request) },
  }
  const service = services.kodeAgents = {
    profiles, hasRuntime: type => type === 'codex',
    adapter: { listModels: async (_route, profile) => {
      assert.ok(profile.id.startsWith('shared-'))
      return ['fixture', 'fixture-updated'].map(id => ({ id, reasoningEfforts: [{ id: 'medium' }, { id: 'high' }] }))
    } },
    recordBinding() {},
  }
  const routes = new Map(), disposers = []
  const ctx = {
    agents, get: key => services[key], provide: (key, value) => { services[key] = value }, logger: { warn() {} },
    effect(fn) { disposers.push(fn()) },
    webServer: { register: entry => { routes.set(entry.path, entry.handler); return () => routes.delete(entry.path) } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'server-old', model: 'server-old-model' }) },
    sessionProjections: { stateOf: () => undefined },
  }
  const prompt = controller.prompt.bind(controller)
  const unregister = registerAgentApi(ctx, service)
  const unhook = installInitialAgentSelection(service, controller)
  const http = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path !== '/api/session/prompt') return void routes.get(path)(req, res)
    void (async () => {
      try {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString())
        res.end(JSON.stringify(await prompt(body)))
      } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ error: error.message })) }
    })()
  })
  return { ctx, controller, received, http, async close() { unhook(); unregister(); http.closeAllConnections(); http.close(); await Promise.all(disposers.map(dispose => dispose())) } }
}

async function until(read, ready, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await read()
    if (ready(result)) return result
    await delay(25)
  }
  assert.fail(message)
}

test('two real backends use the controller’s current Agent settings for DSH and SSH terminals', {
  skip: !binary || process.platform === 'win32', timeout: 45000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-agent-authority-'))
  let local, worker, fixture
  const previousPath = process.env.PATH
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await fixture?.close()
    await worker?.stop(); await local?.stop()
    await rm(root, { recursive: true, force: true })
  })
  const bin = join(root, 'bin'), cwd = join(root, 'workspace')
  await mkdir(bin); await mkdir(cwd)
  const executable = join(bin, 'fixture-agent')
  const argv = join(root, 'terminal-argv')
  const nativeThread = '00700000-0000-4000-8000-000000000001'
  const hookFixture = join(root, 'terminal-hook.mjs')
  const modelServer = join(root, 'model-fixture.mjs')
  await writeFile(hookFixture, `import { writeFile, mkdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
const args = process.argv.slice(2)
await writeFile(${JSON.stringify(argv)}, [process.env.HOME, ...args].join('\\n'))
if (args.includes('--fixture=alpha') && !args.includes('resume')) {
  const folder = join(process.env.CODEX_HOME, 'sessions')
  const file = join(folder, 'rollout-2026-01-01T00-00-00-${nativeThread}.jsonl')
  await mkdir(folder, { recursive: true })
  await writeFile(file, [
    { type: 'session_meta', payload: { id: '${nativeThread}', cwd: process.cwd() } },
    { type: 'turn_context', payload: { model: 'fixture' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Original terminal message' }] } },
  ].map(row => JSON.stringify(row)).join('\\n') + '\\n')
  // Simulate the CLI's installed SessionStart hook over the real bridge socket.
  const socket = createConnection(process.env.KODE_HOOK_SOCK)
  await once(socket, 'connect')
  socket.end(JSON.stringify({ session_id: process.env.KODE_SESSION_ID, hook_event_name: 'SessionStart',
    codex_session_uuid: '${nativeThread}', transcript_path: file }) + '\\n')
  await once(socket, 'close')
}
`)
  await writeFile(modelServer, (await readFile(fixturePath, 'utf8')).replace(
    "data: [{ id: 'fixture', model: 'fixture',",
    "data: [{ id: 'fixture-updated', model: 'fixture-updated', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { id: 'fixture', model: 'fixture',",
  ))
  // The installed CLI accepts the app-server probe and records actual PTY argv.
  // Neither the controlling Agent's absolute path nor its environment is valid here.
  await writeFile(executable, `#!/bin/sh
for arg do
  if [ "$arg" = app-server ]; then exec ${quote(process.execPath)} ${quote(modelServer)}; fi
done
exec ${quote(process.execPath)} ${quote(hookFixture)} "$@"
`, { mode: 0o700 })
  await chmod(executable, 0o700)
  const path = [bin, dirname(process.execPath), process.env.PATH].join(delimiter)
  local = await startNode(join(root, 'controller'), 'controller', path)
  worker = await startNode(join(root, 'worker'), 'worker', path)
  const profile = (id, variant) => ({
    id, name: 'Same Agent name', type: 'codex', origin: 'custom', args: ['--no-daemon', `--fixture=${variant}`],
    executable: `/example/${variant}/fixture-agent`, env: { PRIVATE_FIXTURE: 'controller-only' },
  })
  const a = profile('shared-a', 'alpha'), b = profile('shared-b', 'beta'), retired = profile('worker-old', 'retired')
  const write = async (client, profiles, defaultProfileId, defaults, bindings = {}) => {
    const row = await client.call(registry)
    return client.call(registry, { expected_revision: row.revision, value: {
      ...row.value, profiles, defaultProfileId, modelDefaults: defaults, bindings, dsh_migrated: true,
    } })
  }
  const before = { model: 'fixture', reasoningEffort: 'medium' }
  const after = { model: 'fixture-updated', reasoningEffort: 'high' }
  await write(local.client, [a, b], null, { [a.id]: before }, { 'controller-history': { profile: a } })
  const old = await write(worker.client, [retired], retired.id, { [retired.id]: { model: 'retired-model' } })
  const startingProfiles = await new BackendAgentProfiles(worker.client, join(root, 'unused.json')).open()
  await startingProfiles.bind('pre-enrollment', retired.id)
  await assert.rejects(worker.client.call(`${workbench}/agent-authority`, { node_id: 'controller' }), /paired controlling node/)

  const integrations = '/api/v1/messaging/integrations'
  const roleDoc = `${workbench}/documents/delegation-roles`
  const role = (index, profileId = a.id) => ({
    id: `role-${index}`, name: `Role ${index}`, description: '查'.repeat(998),
    profileId, enabled: index !== 17, model: 'fixture', reasoningEffort: 'medium',
  })
  const writeRoles = async (client, roles) => {
    const before = await client.call(roleDoc)
    return client.call(roleDoc, { expected_revision: before.revision, value: { version: 1, roles } })
  }
  await worker.client.call(integrations, { delegation_trigger_prompt: 'Stale worker policy' })
  await writeRoles(worker.client, [role(99, retired.id)])

  const link = randomBytes(32).toString('hex')
  await worker.client.call(`${workbench}/peers`, { node_id: 'controller', link_token: link })
  await worker.client.call(`${workbench}/agent-authority`, { node_id: 'controller' })
  await local.client.call(`${workbench}/peers`, { node_id: 'worker', link_token: link, url: worker.url })
  const customPrompt = 'Run verification using the controller roles.'
  await local.client.call(integrations, { delegation_trigger_prompt: customPrompt, delegation_auto_scope: 'all' })
  const controllerRoles = await writeRoles(local.client, Array.from({ length: 35 }, (_, index) => role(index)))
  assert.deepEqual(await worker.client.call(roleDoc), controllerRoles, 'roles from multiple bounded peer pages survive intact')
  assert.equal((await worker.client.call(integrations)).delegation_trigger_prompt, customPrompt)
  assert.equal((await worker.client.call(integrations + '?delegation=false')).default_delegation_trigger_prompt, undefined)
  const remoteReader = await worker.client.call('/api/v1/messaging/sessions', {
    session_id: 'worker-policy-reader', runtime: 'external', title: 'Read policy', owner_token: null,
  })
  const nativeCatalog = worker.client.forSession(remoteReader.owner_token)
  const nativeCatalogPath = '/api/v1/messaging/session-tools/catalog'
  const catalogPolicy = await nativeCatalog.call(nativeCatalogPath)
  assert.equal(catalogPolicy.delegationTrigger.prompt, customPrompt)
  assert.equal(catalogPolicy.delegationRoles.length, 34)
  assert.equal(catalogPolicy.delegationRoles.at(-1).id, 'role-34')
  await assert.rejects(worker.client.call(integrations, { delegation_trigger_prompt: 'A worker may not override the rule' }), /managed by the controlling Kode backend/)
  await assert.rejects(writeRoles(worker.client, []), /managed by the controlling Kode backend/)
  await local.client.call(integrations, { delegation_trigger_prompt: '' })
  const defaultPolicy = await local.client.call(integrations)
  assert.equal((await nativeCatalog.call(nativeCatalogPath)).delegationTrigger.prompt, defaultPolicy.default_delegation_trigger_prompt)
  const updatedRoles = await writeRoles(local.client, [role(41, b.id)])
  assert.deepEqual(await worker.client.call(roleDoc), updatedRoles)

  const profiles = await new BackendAgentProfiles(worker.client, join(root, 'unused.json')).open()
  assert.equal(profiles.authorityNodeId, 'controller')
  await profiles.reload()
  assert.deepEqual(profiles.list().map(row => row.id), [a.id, b.id])
  assert.equal(profiles.defaultLaunchProfile().id, a.id, 'automatic default is resolved using the controller’s configuration')
  assert.equal(profiles.get(a.id).executable, 'fixture-agent')
  assert.equal(profiles.get(a.id).env, undefined)
  assert.equal(profiles.binding('controller-history'), undefined)
  assert.equal(profiles.binding('pre-enrollment').backendKey, retired.id)
  await assert.rejects(startingProfiles.setDefaultProfile(retired.id), /Kode 后端管理/)
  await assert.rejects(worker.client.call(registry, { expected_revision: old.revision, value: old.value }), /managed by the controlling Kode backend/)
  await assert.rejects(worker.client.call(`${workbench}/agents`, { action: 'remove', key: retired.id }), /managed by the controlling Kode backend/)

  process.env.PATH = path
  fixture = sessionFixture(cwd, profiles)
  fixture.http.listen(0, '127.0.0.1')
  await once(fixture.http, 'listening')
  const dshPrompt = async id => {
    const response = await fetch(`http://127.0.0.1:${fixture.http.address().port}/api/session/prompt`, {
      method: 'POST', body: JSON.stringify({ sessionId: id, content: [{ type: 'text', text: 'Continue the fixture task' }] }),
    })
    return { status: response.status, value: await response.json() }
  }
  const verifyRoute = (id, profileId, selection) => {
    assert.equal(profiles.binding(id).profile.id, profileId)
    assert.deepEqual(fixture.ctx.agents.get(id).options, { provider: `kode-agent-${profileId}`, ...selection })
  }
  const startTerminal = body => worker.http('/api/v1/sessions', { cwd, transport: 'pty', ...body })
  assert.equal((await startTerminal({ agent_authority_node_id: 'wrong-owner' })).status, 409)
  const firstStart = await startTerminal({ agent_authority_node_id: 'controller' })
  const first = await firstStart.json()
  assert.equal(firstStart.status, 200, first.detail)
  assert.equal(first.backend_key, 'shared-a')
  assert.equal(first.model, before.model)
  await until(() => worker.client.call(`${workbench}/agent-bindings`),
    row => row.value[`native:shared-a:${nativeThread}`]?.model === before.model,
    'the PTY’s native binding was not durably registered')
  await fixture.controller.create({ sessionId: 'old-dsh' })
  assert.equal((await dshPrompt('old-dsh')).status, 200)
  verifyRoute('old-dsh', a.id, before)
  // The second draft already exists; its first send must use the new settings.
  await fixture.controller.create({ sessionId: 'fresh-dsh' })
  await write(local.client, [a, b], b.id, { [b.id]: after })

  assert.equal((await dshPrompt('fresh-dsh')).status, 200)
  verifyRoute('fresh-dsh', b.id, after)
  verifyRoute('old-dsh', a.id, before)
  const secondStart = await startTerminal({ agent_authority_node_id: 'controller' })
  const second = await secondStart.json()
  assert.equal(secondStart.status, 200, second.detail)
  assert.equal(second.backend_key, 'shared-b')
  assert.equal(second.model, after.model)
  const args = await until(() => readFile(argv, 'utf8').catch(() => ''), text => text.includes('--fixture=beta'), 'updated PTY did not start')
  assert.match(args, /--fixture=beta/)
  assert.match(args, /--model\nfixture-updated/)
  assert.match(args, /model_reasoning_effort="high"/)
  assert.equal(args.split('\n')[0], join(root, 'worker'))
  const terminals = await (await worker.http('/api/v1/backends')).json()
  assert.equal(terminals.default_backend_key, 'shared-b')
  assert.ok(!terminals.backends.some(row => row.key === retired.id))
  assert.equal(terminals.backends.find(row => row.key === b.id).default_model, after.model)

  installSessionCreator(fixture.ctx, worker.client, 'worker')
  const delegated = await fixture.ctx.get('kodeSessionCreator').create({ title: 'Feat-Fixture Task', task: 'Verify the worker',
    cwd, requester: 'controller/parent', idempotency_key: 'fixture-delegation', permission: 'workspace-write' })
  verifyRoute(delegated.address.session_id, b.id, after)
  const runtime = new RuntimeBridge(fixture.ctx, worker.client, { intervalMs: 20 }).start()
  try {
    await runtime.publish()
    const handoff = await worker.client.call(`${workbench}/handoff/history`, { source_session_id: 'old-dsh', source_runtime: 'dsh',
      target_runtime: 'dsh', profile_id: b.id, request_id: 'fixture-handoff',
      history: { cwd, title: 'Fixture source', transcript: 'Continue the fixture task', truncated: false } })
    verifyRoute(handoff.sessionId, b.id, after)
    assert.ok(fixture.received.some(row => row.id === handoff.sessionId && row.input.content[0].text.includes('Continue the fixture task')))
    assert.notEqual(handoff.sessionId, 'old-dsh')
  } finally { await runtime.close() }

  // An existing binding remains writable and resumable even with no peer.
  await local.stop()
  await startingProfiles.patchBinding('pre-enrollment', { threadId: 'legacy-offline-thread' })
  await fixture.controller.create({ sessionId: 'offline-dsh' })
  const [offlinePrompt, offlineTerminal] = await Promise.all([dshPrompt('offline-dsh'), startTerminal({ backend_key: retired.id })])
  assert.equal(offlinePrompt.status, 400)
  assert.match(offlinePrompt.value.error, /controlling Kode backend/)
  assert.equal(offlineTerminal.status, 400)
  assert.match((await offlineTerminal.json()).detail, /controlling Kode backend/)
  assert.equal(profiles.binding('offline-dsh'), undefined)
  assert.equal((await dshPrompt('old-dsh')).status, 200)
  await profiles.patchBinding('old-dsh', { threadId: 'worker-original-thread' })
  const stored = await worker.client.call(`${workbench}/agent-bindings`)
  assert.equal(stored.value['old-dsh'].threadId, 'worker-original-thread')
  assert.equal(stored.authority_node_id, 'controller')

  const catalog = await worker.client.call(`${workbench}/catalog`)
  const saved = catalog.tabs.find(tab => tab.session_id === nativeThread)
  assert.equal(saved.agent_id, a.id)
  const transcript = await worker.client.call(`${workbench}/transcript`, { backend_key: saved.backend_key, session_id: nativeThread, cwd })
  assert.equal(transcript.available, true)
  assert.ok(JSON.stringify(transcript.messages).includes('Original terminal message'))
  await worker.stop()
  worker = await startNode(join(root, 'worker'), 'worker', path)
  const offlinePolicy = await worker.client.call(integrations)
  assert.equal(offlinePolicy.default_delegation_trigger_prompt, undefined)
  assert.equal(offlinePolicy.delegation_trigger_prompt, '')
  const resumed = await startTerminal({ backend_key: saved.backend_key, resume_session_uuid: nativeThread })
  assert.equal(resumed.status, 200)
  const reopened = await resumed.json()
  assert.equal(reopened.session_uuid, nativeThread)
  assert.equal(reopened.model, before.model)
  const resumedArgs = await until(() => readFile(argv, 'utf8').catch(() => ''),
    text => text.includes(`resume\n${nativeThread}`), 'offline resume did not start the original PTY')
  assert.match(resumedArgs, /--fixture=alpha/)
  assert.match(resumedArgs, /--model\nfixture\n/)
  assert.match(resumedArgs, /model_reasoning_effort="medium"/)
})
