import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { CORE_STEP_MAP, deploymentHost, shellQuote, bootstrapScript, runProcess, deployRemote, DEPLOY_STEPS } from '../src/remote-deploy.js'
import { ProjectHosts } from '../src/project-hosts.js'
import { UnifiedHosts, hostFromRecord } from '../src/unified-hosts.js'

test('DSH validates its own inputs while SSH argv lives only in the Rust core', async () => {
  const host = deploymentHost({ name: 'Builder', host: 'user@builder.example', port: 2200, configFile: '/example/ssh.conf' })
  assert.equal(host.port, 2200)
  assert.equal(host.config_file, '/example/ssh.conf')
  for (const value of ['-oProxyCommand=bad', 'bad\nhost', 'user host']) assert.throws(() => deploymentHost({ name: 'Bad', host: value }))
  assert.throws(() => deploymentHost({ name: 'Bad', host: 'builder.example', port: 65536 }))
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
  assert.throws(() => bootstrapScript('bad;id', 'a'.repeat(64), {}, '/tmp/kode-dsh-abc'))
  assert.throws(() => bootstrapScript('abc', 'a'.repeat(64), {}, '/etc/evil'))
  const source = await readFile(new URL('../src/remote-deploy.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /StrictHostKeyChecking|spawn\('ssh'|sshArgs/)
  assert.deepEqual(Object.keys(CORE_STEP_MAP).sort(), ['bootstrap', 'package', 'probe', 'register_peer', 'save_host', 'upload'])
  assert.ok(Object.values(CORE_STEP_MAP).every(step => DEPLOY_STEPS.includes(step)))
})

test('deployment cancellation terminates its owned process and reports cancellation', async () => {
  const controller = new AbortController()
  const result = runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal })
  controller.abort(new Error('cancelled by owner'))
  await assert.rejects(result, /cancelled by owner/)
})

const readyEvent = { kind: 'ready', nodeId: 'remote-test', webPort: 47980, backendPort: 47870, token: 'private-web-token' }
function mockClient(log, { fail = false } = {}) {
  return {
    async request(method, path, body) { log.push({ method, path, body }); return {} },
    async call(path, body) {
      log.push({ method: body === undefined ? 'GET' : 'POST', path, body })
      if (path === '/api/v1/hosts/deploy') return { id: 'job-1', upgrade: false, status: 'pending', steps: [] }
      if (path === '/api/v1/hosts/deploy/job-1') return fail
        ? { status: 'failed', steps: [{ step: 'bootstrap', status: 'failed', message: 'failed' }], error: 'bootstrap failed' }
        : { status: 'succeeded', node_id: 'remote-test', steps: [
          { step: 'probe', status: 'done', message: '' }, { step: 'package', status: 'done', message: '' },
          { step: 'upload', status: 'done', message: '' }, { step: 'bootstrap', status: 'done', message: '' },
          { step: 'register_peer', status: 'done', message: '' }, { step: 'save_host', status: 'done', message: '' },
        ] }
      if (path.endsWith('/exec') && body?.stdin_base64) {
        return { code: 0, stdout_base64: Buffer.from(`${JSON.stringify({ step: 'health', status: 'done', message: 'ok' })}\n${JSON.stringify(readyEvent)}\n`).toString('base64'), stderr_base64: '' }
      }
      if (path.endsWith('/exec') || path.endsWith('/upload')) return { code: 0, stdout_base64: '', stderr_base64: '' }
      if (path.endsWith('/cancel')) return { status: 'cancelled' }
      return {}
    },
  }
}

test('GUI and DSH deploy through the same bridge admin API and shared primitives', async () => {
  const log = [], steps = []
  const config = { backendClient: mockClient(log) }
  const run = async (command, args, options = {}) => {
    if (command === 'tar' && args[0] === '-czf') await writeFile(args[1], 'fixture archive')
    if (command === 'tar' && args[0] === '-xzf') {
      const plugin = args.at(-1)
      await mkdir(join(plugin, 'packages/private-ui'), { recursive: true })
      await writeFile(join(plugin, 'package.json'), JSON.stringify({ dependencies: { '@kode/private-ui': '0.1.0' }, bundledDependencies: ['@kode/private-ui'] }))
      await writeFile(join(plugin, 'packages/private-ui/package.json'), JSON.stringify({ name: '@kode/private-ui', version: '0.1.0' }))
    }
    if (options.input && typeof options.input !== 'string') for await (const _chunk of options.input) {}
    return ''
  }
  const result = await deployRemote(deploymentHost({ name: 'Builder', host: 'builder.example' }), config, { run, progress: (step, status) => steps.push([step, status]) })
  assert.equal(result.node_id, 'remote-test')
  assert.equal(result.id, 'remote-test')
  assert.equal(result.remote_port, 47980)
  assert.equal(result.token, 'private-web-token')
  const paths = log.map(row => row.path)
  assert.ok(paths.includes('/api/v1/hosts/deploy'))
  assert.ok(paths.includes('/api/v1/hosts/deploy/job-1'))
  assert.ok(paths.some(path => path === '/api/v1/hosts/remote-test/upload'))
  assert.ok(paths.some(path => path === '/api/v1/hosts/remote-test/exec'))
  assert.ok(log.some(row => row.method === 'PATCH' && row.path === '/api/v1/hosts/remote-test' && row.body.services.dsh_web.token === 'private-web-token'))
  assert.ok(!paths.some(path => path.includes('workbench/peers')))
  assert.ok(steps.some(([step]) => step === 'connect'))
  assert.ok(steps.some(([step]) => step === 'save_host') === false)
  assert.ok(steps.some(([step]) => step === 'save'))
  const install = log.find(row => row.path.endsWith('/exec') && row.body?.stdin_base64)
  const script = Buffer.from(install.body.stdin_base64, 'base64').toString('utf8')
  const request = JSON.parse(Buffer.from(/'([A-Za-z0-9+/=]+)'\nexec /.exec(script)[1], 'base64').toString('utf8'))
  assert.equal(request.dshVersion, JSON.parse(await readFile(new URL('../kode-extension/package.json', import.meta.url), 'utf8')).kodeNewUi.dsh)
  assert.ok(log.some(row => row.body?.op_id))
  assert.ok(log.every(row => !JSON.stringify(row.body ?? {}).includes('StrictHostKeyChecking')))
})

test('failed shared jobs stop before the DSH install step', async () => {
  const log = []
  await assert.rejects(deployRemote(deploymentHost({ name: 'Builder', host: 'builder.example' }), { backendClient: mockClient(log, { fail: true }) }, { progress() {} }), /bootstrap failed/)
  assert.ok(!log.some(row => row.path.endsWith('/upload')))
  assert.ok(!log.some(row => row.method === 'PATCH'))
})

test('cancelling a DSH deployment cancels the shared job and the running operation', async () => {
  const log = [], controller = new AbortController()
  const client = mockClient(log)
  client.call = async (path, body) => {
    log.push({ method: body === undefined ? 'GET' : 'POST', path, body })
    if (path === '/api/v1/hosts/deploy') { controller.abort(new Error('取消')); return { id: 'job-1' } }
    return { status: 'pending', steps: [] }
  }
  await assert.rejects(deployRemote(deploymentHost({ name: 'Builder', host: 'builder.example' }), { backendClient: client }, { signal: controller.signal, progress() {} }))
  assert.ok(log.some(row => row.path === '/api/v1/hosts/deploy/job-1/cancel'))
  assert.ok(log.some(row => row.path.startsWith('/api/v1/hosts/ops/') && row.path.endsWith('/cancel')))
})

test('unified host records replace the ssh-hosts document after one migration', async () => {
  const log = []
  const record = { node_id: 'ssh-peer', display_name: 'marx-cvm', ssh: { host: 'cvm.example', port: 2222 }, aliases: ['marx-cvm'], services: { dsh_web: { remote_port: 33995, token: 'web-token' } } }
  const client = {
    async call(path, body) {
      log.push({ method: body === undefined ? 'GET' : 'POST', path, body })
      if (path.endsWith('/documents/ssh-hosts')) return { revision: 1, value: [{ id: 'marx-cvm', name: 'marx-cvm', host: 'cvm.example', port: 2222, remote_port: 33995, token: 'web-token' }] }
      if (path === '/api/v1/hosts') return { hosts: [record] }
      return {}
    },
    async request(method, path, body) { log.push({ method, path, body }); return {} },
  }
  const hosts = new UnifiedHosts(client)
  assert.deepEqual(await hosts.read(), [hostFromRecord(record)])
  await hosts.read()
  assert.equal(log.filter(row => row.path.endsWith('/documents/ssh-hosts')).length, 1)
  assert.equal(log.filter(row => row.path === '/api/v1/hosts/migrate').length, 1)
  assert.equal(log.filter(row => row.path === '/api/v1/hosts').length, 2)
  assert.equal((await hosts.read())[0].name, 'marx-cvm')
  assert.equal(hostFromRecord({ ...record, services: {} }), undefined)
})

test('deployment jobs deduplicate work, stream metadata, persist private credentials and permit retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-deploy-jobs-')), result = Promise.withResolvers()
  let calls = 0
  const manager = new ProjectHosts({}, { projectHostsFile: join(root, 'hosts.json'), deployRemote: async (host, _config, { progress }) => {
    calls++; progress('connect', 'running', 'Connecting'); await result.promise
    progress('connect', 'done', 'Connected')
    return { ...host, remote_port: 47980, token: 'private-web-token', managed: true, node_id: 'remote-test' }
  } })
  manager.connect = async () => ({})
  try {
    const input = { name: 'Builder', host: 'builder.example' }
    const initial = manager.startDeployment(input)
    assert.equal(manager.startDeployment(input).id, initial.id); assert.equal(calls, 1)
    const updates = [], job = manager.deployments.get(initial.id)
    job.listeners.add(() => updates.push(manager.deploymentView(job)))
    result.resolve(); await job.promise
    assert.equal(job.status, 'done'); assert.ok(updates.some(update => update.steps.some(step => step.step === 'save' && step.status === 'running')))
    assert.doesNotMatch(JSON.stringify(manager.deploymentView(job)), /private-web-token/)
    assert.equal(JSON.parse(await readFile(join(root, 'hosts.json'), 'utf8'))[0].token, 'private-web-token')
    const again = manager.startDeployment(input); await manager.deployments.get(again.id).promise
    assert.equal(manager.hosts.length, 1); assert.equal(manager.hosts[0].id, job.result.id)
  } finally { await manager.close(); await rm(root, { recursive: true, force: true }) }
})

test('failed and cancelled deployments never register an incomplete Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-deploy-fail-'))
  const manager = new ProjectHosts({}, { projectHostsFile: join(root, 'hosts.json'), deployRemote: async () => { throw new Error('Connection failed') } })
  try {
    const failed = manager.startDeployment({ name: 'Builder', host: 'builder.example' }); const job = manager.deployments.get(failed.id); await job.promise
    assert.equal(job.status, 'failed'); assert.equal(manager.hosts.length, 0)
    manager.config.deployRemote = async (_host, _config, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    const pending = manager.startDeployment({ name: 'Builder', host: 'builder.example' }); const cancelled = manager.deployments.get(pending.id)
    cancelled.controller.abort(new Error('cancelled')); await cancelled.promise
    assert.equal(cancelled.status, 'cancelled'); assert.equal(manager.hosts.length, 0)
  } finally { await manager.close(); await rm(root, { recursive: true, force: true }) }
})

test('ProjectHosts.openTunnel falls back to KODE_SSH_TUNNEL_COMMAND with --kode-ssh-tunnel', async t => {
  const previous = process.env.KODE_SSH_TUNNEL_COMMAND
  t.after(() => { if (previous === undefined) delete process.env.KODE_SSH_TUNNEL_COMMAND; else process.env.KODE_SSH_TUNNEL_COMMAND = previous })
  process.env.KODE_SSH_TUNNEL_COMMAND = '/Applications/kode.app/Contents/MacOS/kode-gui'
  const seen = []
  const manager = new ProjectHosts({}, {}, async (command, host, args) => { seen.push({ command, host, args }); return { url: 'http://127.0.0.1:1', close() {} } })
  await manager.openTunnel({ host: 'builder.example' })
  assert.deepEqual(seen[0].command, '/Applications/kode.app/Contents/MacOS/kode-gui')
  assert.deepEqual(seen[0].args, ['--kode-ssh-tunnel'])
})

test('SSH deployment plugin archive can load project-hosts.js and unified-hosts.js in isolation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-deploy-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const extracted = join(root, 'extracted')
  await mkdir(extracted)
  let sourceArgs
  const run = async (command, args) => {
    if (command === 'tar' && args[0] === '-czf' && args.includes('package.json')) { sourceArgs = args; return runProcess(command, args) }
    if (command === 'tar' && args[0] === '-xzf') return runProcess(command, args)
    if (command === 'tar' && args[0] === '-czf') { await writeFile(args[1], 'fixture'); return '' }
    return ''
  }
  const log = []
  await deployRemote(deploymentHost({ name: 'Builder', host: 'builder.example' }), { backendClient: mockClient(log) }, { run, progress() {} })
  assert.ok(sourceArgs)
  const archive = join(root, 'plugin.tar.gz')
  const replay = sourceArgs.slice(); replay[1] = archive
  await runProcess('tar', replay)
  await runProcess('tar', ['-xzf', archive, '-C', extracted])
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(extracted, 'node_modules'), 'dir')
  const mod = await import(pathToFileURL(join(extracted, 'src/project-hosts.js')).href)
  assert.equal(typeof mod.registerProjectHosts, 'function')
  const unified = await import(pathToFileURL(join(extracted, 'src/unified-hosts.js')).href)
  assert.equal(typeof unified.UnifiedHosts, 'function')
})
