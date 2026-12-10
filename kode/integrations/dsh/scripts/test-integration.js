/** Start an isolated Rust backend and run the JavaScript contract/host tests against it. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm, readdir, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
const directory = dirname(fileURLToPath(import.meta.url))
const project = resolve(directory, '../../..')
async function run(command, args, env = process.env) {
  const child = spawn(command, args, { cwd: project, env, stdio: 'inherit' })
  const [code] = await once(child, 'exit')
  if (code !== 0) throw new Error(`${command} failed (${code})`)
}
const requested = process.argv.slice(2)
if (requested.some(name => !/^[a-z0-9.-]+\.test\.js$/i.test(name))) throw new Error('Pass test file basenames, such as agent-authority.test.js')
await run('cargo', ['build', '-p', 'kode-cli', '--bin', 'kode'])
const binary = join(process.env.CARGO_TARGET_DIR ? resolve(project, process.env.CARGO_TARGET_DIR) : join(project, 'target'), 'debug/kode')
const root = await mkdtemp(join(tmpdir(), 'kode-dsh-integration-'))
await mkdir(join(root, 'codex-home'))
const tokenFile = join(root, 'admin.token')
const configFile = join(root, 'config.json')
await writeFile(tokenFile, randomBytes(32).toString('hex'), { mode: 0o600 })
await writeFile(configFile, JSON.stringify({ node_id: 'integration', database: join(root, 'messages.sqlite'), peers: [] }))
const backend = spawn(binary, ['--kode-workbench-server', '--config', configFile, '--token-file', tokenFile, '--bind', '127.0.0.1:0'], { env: { ...process.env, KODE_GUI_STATE_PATH: join(root, 'gui-state.json'), KODE_CLOUD_SYNC_CONFIG: join(root, 'cloud-sync.json'), KODE_MEMORY_ROOT: join(root, 'memory'), KODE_AGENT_HUB_HOME: join(root, 'agent-home'), CODEX_HOME: join(root, 'codex-home') }, stdio: ['ignore', 'pipe', 'inherit'] })
try {
  const address = await new Promise((resolve, reject) => {
    let text = ''
    const timer = setTimeout(() => reject(new Error('backend startup timed out')), 10000)
    backend.on('error', reject)
    backend.on('exit', code => { clearTimeout(timer); reject(new Error(`backend exited (${code})`)) })
    backend.stdout.on('data', bytes => { text += bytes; const match = text.match(/kode-session-server integration (127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]) } })
  })
  const files = (requested.length ? requested : (await readdir(resolve(directory, '../test'))).filter(f => f.endsWith('.test.js'))).map(f => resolve(directory, '../test', f))
  const runtimeHook = process.env.KODE_DSH_COMPAT_RUNTIME ? ['--import', resolve(directory, 'desktop-runtime-test-hook.js')] : []
  await run(process.execPath, [...runtimeHook, '--test', '--test-concurrency=1', ...files], { ...process.env, KODE_TEST_BACKEND_URL: `http://${address}`, KODE_TEST_TOKEN_FILE: tokenFile, KODE_TEST_BACKEND_BINARY: binary })
} finally {
  const exited = once(backend, 'exit'); backend.kill('SIGINT'); await exited
  await rm(root, { recursive: true, force: true })
}
