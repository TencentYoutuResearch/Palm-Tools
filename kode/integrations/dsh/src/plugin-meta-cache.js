/**
 * Persistent metadata cache for DSH's `pluginPackages.metaOf(specifier, parentURL)`.
 *
 * On startup, `dsh-plugin-recommendations` calls `pluginManager.listBundles()` when
 * warming `/api/skills/list`, which synchronously invokes `metaOf()` hundreds of times
 * across all shipped bundles (thousands of synchronous ESM resolutions + locale JSON
 * reads), blocking the Node event loop for 25-35s on every cold restart.
 *
 * Caching valid (error-free) metadata by `(specifier, resolvedPackageDir)` and
 * persisting it across restarts keyed by `ProfileRuntimeResolution` fingerprints
 * turns every restart's metadata lookup into a sub-millisecond in-memory hit while
 * automatically invalidating whenever DSH or any profile plugin changes.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const installed = Symbol.for('kode.plugin-meta-cache.v1')
const PERSIST_DEBOUNCE_MS = 400

function sha256(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function inspectResolution(resolution) {
  if (!resolution || typeof resolution !== 'object') {
    return { installationFingerprint: 'none', profileFingerprint: 'none', installationDirs: new Set() }
  }
  const entries = Array.isArray(resolution.entries) ? resolution.entries : []
  const installationEntries = []
  const profileEntries = []
  const installationDirs = new Set()
  for (const entry of entries) {
    if (entry?.scope === 'installation') {
      installationEntries.push(entry)
      if (typeof entry.dir === 'string' && entry.dir) installationDirs.add(entry.dir)
    } else {
      profileEntries.push(entry)
    }
  }
  return {
    installationFingerprint: sha256(installationEntries),
    profileFingerprint: sha256({
      profileDir: resolution.profileDir ?? null,
      localPackageNames: resolution.localPackageNames ?? [],
      profileEntries,
      bundlePlugins: resolution.bundlePlugins ?? [],
      linkedRoots: resolution.linkedRoots ?? [],
    }),
    installationDirs,
  }
}

function getMethod(target, key) {
  for (let owner = target; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)
    if (descriptor) return typeof descriptor.value === 'function' ? descriptor.value : undefined
  }
  return undefined
}

function loadDiskBuckets(cacheFile, info) {
  const buckets = { installation: new Map(), profile: new Map() }
  if (!cacheFile) return buckets
  try {
    const data = JSON.parse(readFileSync(cacheFile, 'utf8'))
    if (data?.version !== 1) return buckets
    if (data.installation?.fingerprint === info.installationFingerprint && Array.isArray(data.installation.entries)) {
      for (const [key, value] of data.installation.entries) {
        if (typeof key === 'string') buckets.installation.set(key, value === null ? undefined : value)
      }
    }
    if (data.profile?.fingerprint === info.profileFingerprint && Array.isArray(data.profile.entries)) {
      for (const [key, value] of data.profile.entries) {
        if (typeof key === 'string') buckets.profile.set(key, value === null ? undefined : value)
      }
    }
  } catch { /* missing or unreadable cache starts cold */ }
  return buckets
}

export function installPluginMetaCache(packages, { cacheFile } = {}) {
  if (!packages || packages[installed]) return () => {}
  const originalMetaOf = getMethod(packages, 'metaOf')
  if (!originalMetaOf) return () => {}
  const originalReplace = getMethod(packages, 'replace')

  const ownBefore = new Map()
  for (const key of ['metaOf', ...(originalReplace ? ['replace'] : [])]) {
    ownBefore.set(key, Object.getOwnPropertyDescriptor(packages, key))
  }

  let currentResolution = packages.resolution
  let resolutionInfo = inspectResolution(currentResolution)
  let buckets = loadDiskBuckets(cacheFile, resolutionInfo)
  let persistTimer = null
  let saving = Promise.resolve()
  let disposed = false

  const flushDisk = () => {
    if (!cacheFile) return
    const payload = {
      version: 1,
      installation: {
        fingerprint: resolutionInfo.installationFingerprint,
        entries: [...buckets.installation.entries()].map(([k, v]) => [k, v === undefined ? null : v]),
      },
      profile: {
        fingerprint: resolutionInfo.profileFingerprint,
        entries: [...buckets.profile.entries()].map(([k, v]) => [k, v === undefined ? null : v]),
      },
    }
    saving = saving.then(async () => {
      await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 })
      const tmp = `${cacheFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 })
      await rename(tmp, cacheFile)
    }).catch(() => {})
  }

  const schedulePersist = () => {
    if (!cacheFile || disposed || persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      flushDisk()
    }, PERSIST_DEBOUNCE_MS)
    persistTimer.unref?.()
  }

  const syncResolution = () => {
    if (packages.resolution === currentResolution) return
    const prev = resolutionInfo
    currentResolution = packages.resolution
    resolutionInfo = inspectResolution(currentResolution)
    if (resolutionInfo.installationFingerprint !== prev.installationFingerprint) buckets.installation.clear()
    if (resolutionInfo.profileFingerprint !== prev.profileFingerprint) buckets.profile.clear()
  }

  packages.metaOf = function (specifier, parentURL) {
    syncResolution()
    let pkgDir
    if (typeof this.packageOf === 'function') {
      try { pkgDir = this.packageOf(specifier, parentURL)?.dir } catch { /* fall back to parentURL */ }
    }
    const scope = pkgDir && resolutionInfo.installationDirs.has(pkgDir) ? 'installation' : 'profile'
    const key = JSON.stringify([specifier, pkgDir ?? parentURL])
    const bucket = buckets[scope]
    if (bucket.has(key)) return bucket.get(key)
    const meta = originalMetaOf.call(this, specifier, parentURL)
    if (meta?.error === undefined) {
      bucket.set(key, meta)
      schedulePersist()
    }
    return meta
  }

  if (originalReplace) {
    packages.replace = function (successor) {
      const result = originalReplace.call(this, successor)
      syncResolution()
      return result
    }
  }

  packages[installed] = true
  return () => {
    if (!packages[installed]) return
    disposed = true
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; flushDisk() }
    for (const [key, descriptor] of ownBefore) {
      if (descriptor) Object.defineProperty(packages, key, descriptor)
      else delete packages[key]
    }
    delete packages[installed]
  }
}
