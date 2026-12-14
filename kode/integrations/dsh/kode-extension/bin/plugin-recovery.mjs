/** Recover a Kode-owned dsh plugin installer whose launcher exited. */
import { execFileSync } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

const ENOENT = 'ENOENT'

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function commandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}").CommandLine`
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }).trim() || null
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null
  } catch {
    return null
  }
}

function parentPid(pid) {
  try {
    if (process.platform === 'win32') {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}").ParentProcessId`
      const value = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }).trim())
      return Number.isSafeInteger(value) && value > 0 ? value : null
    }
    const value = Number(execFileSync('ps', ['-p', String(pid), '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim())
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function childPids(pid) {
  if (process.platform === 'win32') return []
  try {
    return execFileSync('pgrep', ['-P', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\s+/).map(Number).filter(Number.isSafeInteger)
  } catch {
    return []
  }
}

function stop(pid, grouped) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      })
    } catch (error) {
      if (isAlive(pid)) throw error
    }
    return
  }
  process.kill(grouped ? -pid : pid, 'SIGTERM')
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function normalized(value, platform) {
  const path = value.replaceAll('\\', '/')
  return platform === 'win32' ? path.toLowerCase() : path
}

function ownsInstallRun(command, roots, platform) {
  if (!command) return false
  const text = normalized(command, platform)
  const installer = /\bdsh\b[^\n]*\bplugin\b/.test(text) || /\b(?:pnpm|npm)\b[^\n]*\badd\b/.test(text)
  return installer && roots.some(root => text.includes(normalized(root, platform)))
}

async function operationPids(pid, roots, io, platform) {
  const found = new Set()
  let current = pid
  while (current && !found.has(current)) {
    const command = io.commandLine(current)
    if (!ownsInstallRun(command, roots, platform)) break
    found.add(current)
    current = io.parentPid(current)
  }
  const visit = parent => {
    for (const child of io.childPids(parent)) {
      if (found.has(child)) continue
      found.add(child)
      visit(child)
    }
  }
  visit(pid)
  return [...found]
}

/**
 * dsh records the pnpm run that owns a profile write. If the launcher that
 * started it exited first, the run can stay alive forever and every later
 * `dsh plugin` call refuses to touch the profile. Only stop a matching orphan
 * that belongs to this extension when the profile is in the shared home.
 *
 * A live PID whose command line does not belong to this profile is unrelated
 * (the stale record's PID was reused); removing the record is the safe repair.
 */
export async function recoverStalePluginOperation({ data, dshHome, profile = 'kode', sharedHome = false, io = {} }) {
  const platform = io.platform ?? process.platform
  const record = join(dshHome, 'profiles', profile, '.plugin-manager', 'run.json')
  const read = io.read ?? (path => readFile(path, 'utf8'))
  const remove = io.remove ?? (path => rm(path, { force: true }))
  const alive = io.alive ?? isAlive
  const getCommand = io.commandLine ?? commandLine
  const getParent = io.parentPid ?? parentPid
  const getChildren = io.childPids ?? childPids
  const kill = io.stop ?? stop
  const sleep = io.wait ?? wait
  const now = io.now ?? Date.now

  let text
  try {
    text = await read(record)
  } catch (error) {
    if (error?.code === ENOENT) return { recovered: false }
    throw error
  }

  let tree
  try {
    const value = JSON.parse(text)
    if (Number.isSafeInteger(value?.pid) && value.pid > 0 && typeof value.grouped === 'boolean') {
      tree = { pid: value.pid, grouped: value.grouped }
    }
  } catch {
    // dsh itself refuses an unparsable record; this private profile has one writer.
  }
  if (!tree) {
    if (sharedHome) throw new Error('Invalid dsh plugin operation record; inspect the shared profile before retrying')
    await remove(record)
    return { recovered: true, reason: 'invalid-record' }
  }
  if (!alive(tree.pid)) {
    await remove(record)
    return { recovered: true, reason: 'dead-run', pid: tree.pid }
  }

  const roots = sharedHome ? [data] : [data, dshHome]
  const command = getCommand(tree.pid)
  if (!ownsInstallRun(command, roots, platform)) {
    if (sharedHome) throw new Error(`Cannot verify ownership of active dsh installer ${tree.pid}; wait for it before retrying`)
    await remove(record)
    return { recovered: true, reason: 'unrelated-process', pid: tree.pid }
  }

  const pids = await operationPids(tree.pid, roots, { commandLine: getCommand, parentPid: getParent, childPids: getChildren }, platform)
  for (const pid of pids) {
    try { kill(pid, pid === tree.pid && tree.grouped) } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  // Give the process tree a bounded chance to release the profile manifest.
  const deadline = now() + 5000
  while (pids.some(alive) && now() < deadline) await sleep(100)
  if (pids.some(alive)) {
    throw new Error(`stale dsh installer ${tree.pid} in ${dshHome} is still running; stop it and retry`)
  }

  await remove(record)
  return { recovered: true, reason: 'stale-installer', pid: tree.pid, pids }
}
