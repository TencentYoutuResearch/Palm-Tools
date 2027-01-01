/** Own a native ACP process tree without a shell or inherited Host credentials. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HOST_ONLY_ENV } from './agent-profiles.js'
import { effectiveCliPath } from './agent-defaults.js'
import { resolveSpawnInvocation, setEnvPath, terminateProcessTree } from './spawn-command.js'

const registryPath = () => process.env.KODE_STATE_HOME
  ? join(process.env.KODE_STATE_HOME, 'acp-process-groups.json')
  : process.env.NODE_TEST_CONTEXT
    ? join(tmpdir(), `kode-acp-process-groups.test-${process.env.NODE_TEST_WORKER_ID ?? 0}.json`)
    : join(homedir(), '.kode', 'acp-process-groups.json')

function readRegistry(file) {
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(entries) ? entries : []
  } catch { return [] }
}

function writeRegistry(entries, file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 })
  renameSync(tmp, file)
}

// ACP groups are detached, so state.close() lives only in this Host's memory. Persist
// the PGID so a crashed / SIGKILLed Host can be cleaned up by whichever Host starts next.
function registerGroup(pgid, command, file = registryPath()) {
  const entry = { pgid, ownerPid: process.pid, command, startedAt: Date.now() }
  writeRegistry([...readRegistry(file).filter(item => item?.pgid !== pgid), entry], file)
}

function unregisterGroup(pgid, file = registryPath()) {
  writeRegistry(readRegistry(file).filter(item => item?.pgid !== pgid), file)
}

function signalable(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' && error.code !== 'EINVAL' }
}

function groupKill(target, signal, kill) {
  try { kill(target, signal) } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM' && error.code !== 'EINVAL') throw error
  }
}

/** Reap ACP process groups whose owning DSH Host is gone. Safe to call on every start. */
export async function reapOrphanAgentGroups({ file = registryPath(), kill = process.kill, isAlive = signalable, platform = process.platform, graceMs = 2000, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const entries = readRegistry(file)
  if (!entries.length) return []
  const target = pgid => platform === 'win32' ? pgid : -pgid
  const live = entries.filter(entry => entry && Number.isInteger(entry.pgid) && isAlive(target(entry.pgid)))
  const orphans = live.filter(entry => Number.isInteger(entry.ownerPid) && entry.ownerPid !== process.pid && !isAlive(entry.ownerPid))
  if (!orphans.length) {
    if (live.length !== entries.length) writeRegistry(live, file)
    return []
  }
  for (const { pgid } of orphans) groupKill(target(pgid), 'SIGTERM', kill)
  await wait(graceMs)
  for (const { pgid } of orphans) if (isAlive(target(pgid))) groupKill(target(pgid), 'SIGKILL', kill)
  const orphanIds = new Set(orphans.map(entry => entry.pgid))
  writeRegistry(live.filter(entry => !orphanIds.has(entry.pgid)), file)
  return orphans.map(entry => entry.pgid)
}

export function signalAgentProcess(child, signal, { platform = process.platform, killGroup = process.kill } = {}) {
  if (!child.pid) return
  try { return platform === 'win32' ? child.kill(signal) : killGroup(-child.pid, signal) }
  catch (error) {
    if (error.code === 'ESRCH') return
    if (error.code !== 'EPERM') throw error
    // A protected/reaped process group must not crash the Host's cleanup timer.
    // Fall back to the specific child we own; never signal an unrelated PID.
    if (child.exitCode !== null || child.signalCode !== null) return
    try { return child.kill(signal) } catch (fallback) { if (fallback.code !== 'ESRCH' && fallback.code !== 'EPERM') throw fallback }
  }
}
export function spawnAgent(command, args, cwd, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  if (extraEnv?.PATH === undefined) setEnvPath(env, effectiveCliPath())
  for (const name of HOST_ONLY_ENV) delete env[name]
  if (cwd && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Working directory missing (worktree cleaned up): ${cwd}`)
  }
  const invocation = resolveSpawnInvocation(command, args, { env, cwd })
  const child = spawn(invocation.command, invocation.args, {
    cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    ...(invocation.batch ? { windowsHide: true } : {}),
  })
  if (child.pid) {
    // Best-effort: a registry write failure must never block session startup.
    try { registerGroup(child.pid, command) } catch {}
  }
  const state = { child, closed: false, stderr: '', error: undefined }
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { state.stderr = (state.stderr + chunk).slice(-8192) })
  child.on('error', error => { state.error = error; state.closed = true })
  child.on('exit', (code, signal) => { state.closed = true; state.error ??= new Error(`Agent process exited (${signal ?? code})`) })
  const kill = signal => signalAgentProcess(child, signal)
  let closing
  state.close = (graceMs = 2000) => closing ??= (async () => {
    state.closed = true
    if (!child.pid) return
    const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit').catch(() => {})
    if (invocation.batch) await terminateProcessTree(child)
    else kill('SIGTERM')
    let timer
    const forced = new Promise(resolve => { timer = setTimeout(resolve, graceMs) })
    try { await Promise.race([exited, forced]) } finally {
      clearTimeout(timer); kill('SIGKILL')
      try { unregisterGroup(child.pid) } catch {}
    }
  })()
  return state
}
