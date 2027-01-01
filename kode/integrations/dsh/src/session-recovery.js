/** Recover only recognized legacy JSONL failures, using the maintenance writer lock. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { symbols } from '@deepseek-ai/cordis'

const run = promisify(execFile)
const worker = fileURLToPath(new URL('../scripts/repair-inbox-history.py', import.meta.url))
const recoverable = /system\/message requires a protected first surface head|invalid persisted inbox splice|turn\/start does not open the expected turn/
const installations = new WeakMap()
const MAX_LOCATION_ENTRIES = 4096
const MAX_MISSING_ENTRIES = 2048
const MISSING_TTL_MS = 3_000

function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  let listener
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      listener = () => reject(signal.reason)
      signal.addEventListener('abort', listener, { once: true })
    }),
  ]).finally(() => {
    if (listener) signal.removeEventListener('abort', listener)
  })
}

export function recoveryLocation(error, id) {
  if (error?.name !== 'SessionPersistenceCorruptionError' || !recoverable.test(error.message)) return
  const path = error.message.match(/\(raw log: (.+)\)$/)?.[1]
  if (!path || !id || basename(id) !== id || id === '.' || id === '..') return
  const directory = dirname(path), sessions = dirname(dirname(directory))
  if (basename(path) !== 'session.v4.jsonl.zstd' || basename(directory) !== id || basename(sessions) !== 'sessions' || resolve(path) !== path) return
  return { path, home: dirname(sessions) }
}

export async function repairStoredSession({ id, home, signal }) {
  // Resolve the same released reader used by this adapter, not a different
  // globally installed harness. The worker validates both relationships and Session.
  const modules = resolve(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-session'))), '../../..')
  const { stdout } = await run('python3', [worker, '--home', home, '--session-id', id,
    '--runtime-modules', modules, '--node', process.execPath, '--apply'],
  { signal, maxBuffer: 1024 * 1024 })
  return JSON.parse(stdout)
}

/** Install below both history queries and resume. Every failed open retries at most once. */
export function installSessionRecovery(ctx, { repair = repairStoredSession, missingTtlMs = MISSING_TTL_MS } = {}) {
  const storage = ctx.sessionPersistence?.[symbols.original] ?? ctx.sessionPersistence
  const existing = installations.get(storage)
  if (existing) { existing.users++; return existing.release }
  const open = storage.open, pending = new Map()
  const state = { users: 1, release }
  let clearMissing
  const wrapped = async function(id, access, options) {
    if (access === 'write') clearMissing?.(id)
    try { return await open.call(this, id, access, options) }
    catch (original) {
      options?.signal?.throwIfAborted()
      const location = recoveryLocation(original, id)
      if (!location) throw original
      let task = pending.get(id)
      if (!task) {
        // Do not let one disconnected reader cancel a repair shared with others.
        task = Promise.resolve().then(() => repair({ id, ...location })).then(report => {
          if (report.applied) ctx.logger.warn('Kode repaired session %s; original log backup: %s', id, report.backup)
          return report
        }).finally(() => pending.delete(id))
        pending.set(id, task)
      }
      try { await task }
      catch (error) {
        ctx.logger.warn('Kode could not repair session %s: %s', id, error.message)
        throw original
      }
      options?.signal?.throwIfAborted()
      return open.call(this, id, access, options)
    }
  }

  // JsonlSessionPersistence.findLog() scans every project directory on disk
  // (3 fs ops per project, throwing ENOENT on every miss). With tens of
  // worktree project directories, repeated stat/open lookups saturate the
  // event loop and libuv threadpool. Cache verified session directories in O(1),
  // coalesce concurrent misses, and fall back to the full scan on any miss.
  const restorers = []
  const patchMethod = (name, makeWrapper) => {
    const original = storage[name]
    if (typeof original !== 'function') return
    const hadOwn = Object.prototype.hasOwnProperty.call(storage, name)
    const replacement = makeWrapper(original)
    storage[name] = replacement
    restorers.push(() => {
      if (storage[name] !== replacement) return
      if (hadOwn) storage[name] = original
      else delete storage[name]
    })
  }

  if (typeof storage.findLog === 'function' && typeof storage.resolveGenerationInDirectory === 'function') {
    const locations = new Map()
    const missing = new Map()
    const inflight = new Map()
    const bypassingMissing = new Set()
    const rememberLocation = (id, dir) => {
      if (!id || !dir) return
      if (locations.has(id)) locations.delete(id)
      locations.set(id, dir)
      if (locations.size > MAX_LOCATION_ENTRIES) locations.delete(locations.keys().next().value)
    }
    const rememberMissing = id => {
      if (!id || missingTtlMs <= 0) return
      if (missing.has(id)) missing.delete(id)
      missing.set(id, Date.now() + missingTtlMs)
      if (missing.size > MAX_MISSING_ENTRIES) missing.delete(missing.keys().next().value)
    }
    clearMissing = id => { if (id) missing.delete(id) }

    patchMethod('findLog', origFindLog => async function(id, signal) {
      signal?.throwIfAborted()
      const cachedDir = locations.get(id)
      if (cachedDir) {
        const selected = await this.resolveGenerationInDirectory(cachedDir, signal)
        if (selected !== undefined) {
          rememberLocation(id, dirname(selected.sourcePath))
          missing.delete(id)
          return selected
        }
        locations.delete(id)
      }
      if (!bypassingMissing.has(id)) {
        const missUntil = missing.get(id)
        if (missUntil !== undefined) {
          if (missUntil > Date.now()) return undefined
          missing.delete(id)
        }
      }
      let scan = inflight.get(id)
      if (!scan) {
        scan = Promise.resolve()
          .then(() => origFindLog.call(this, id))
          .then(selected => {
            if (selected?.sourcePath) {
              rememberLocation(id, dirname(selected.sourcePath))
              missing.delete(id)
            } else if (!bypassingMissing.has(id)) {
              rememberMissing(id)
            }
            return selected
          })
          .finally(() => {
            if (inflight.get(id) === scan) inflight.delete(id)
          })
        inflight.set(id, scan)
      }
      return await raceSignal(scan, signal)
    })

    patchMethod('list', origList => async function(options) {
      const snapshots = await origList.call(this, options)
      if (Array.isArray(snapshots)) {
        for (const snap of snapshots) {
          const id = snap?.header?.id
          if (id && snap.location?.kind === 'jsonl' && typeof snap.location.path === 'string') {
            rememberLocation(id, dirname(snap.location.path))
            missing.delete(id)
          }
        }
      }
      return snapshots
    })

    patchMethod('create', origCreate => async function(header, options) {
      const id = header?.id
      if (id) { missing.delete(id); bypassingMissing.add(id) }
      try { return await origCreate.call(this, header, options) }
      finally { if (id) bypassingMissing.delete(id) }
    })

    patchMethod('delete', origDelete => async function(id, options) {
      locations.delete(id)
      missing.delete(id)
      try { return await origDelete.call(this, id, options) }
      finally { locations.delete(id); missing.delete(id) }
    })
  }

  function release() {
    if (--state.users) return
    if (storage.open === wrapped) storage.open = open
    for (const restore of restorers) restore()
    installations.delete(storage)
  }
  storage.open = wrapped
  installations.set(storage, state)
  return release
}
