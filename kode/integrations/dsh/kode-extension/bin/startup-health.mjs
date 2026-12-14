import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdtemp, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { basename, dirname, join } from 'node:path'

export function startupEnvironment(parent, dshHome) {
  const env = { ...parent, DSH_HOME: dshHome, CI: '1' }
  const noProxy = [...new Set([env.NO_PROXY, env.no_proxy, '127.0.0.1,localhost,::1,[::1]']
    .flatMap(value => (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean)))].join(',')
  env.NO_PROXY = env.no_proxy = noProxy
  for (const key of Object.keys(env)) {
    if (['NODE_OPTIONS', 'NODE_PATH', 'KODE_DSH_HOME', 'KODE_BRIDGE_TOKEN'].includes(key.toUpperCase())) delete env[key]
  }
  return env
}

async function statIfPresent(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

function holderGone(record) {
  let pid
  if (/^\d+\s*$/.test(record)) pid = Number(record.trim())
  else try { pid = JSON.parse(record)?.pid } catch {}
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false
  try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
}

export async function clearStaleLock(path, log, { now = Date.now, staleMs = 30 * 60_000 } = {}) {
  const info = await statIfPresent(path)
  if (!info?.isFile() || info.size > 4096) return false
  const record = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (record == null) return false
  const stale = () => holderGone(record) || (!record.trim() && now() - info.mtimeMs >= staleMs)
  if (!stale()) return false
  // Coordinate with upstream dsh-atomic-write's dead-lock takeover protocol.
  const claim = path + '.takeover-' + createHash('sha256').update(record).digest('hex').slice(0, 16)
  const abandoned = await statIfPresent(claim)
  if (abandoned?.isFile() && abandoned.size <= 4096) {
    const owner = await readFile(claim, 'utf8').catch(() => null)
    const observed = await statIfPresent(claim)
    if (owner !== null && holderGone(owner) && observed?.ino === abandoned.ino && observed.mtimeMs === abandoned.mtimeMs) {
      await unlink(claim).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
  }
  try { await writeFile(claim, `${process.pid}\n`, { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code === 'EEXIST' || error.code === 'ENOENT') return false; throw error }
  try {
    const latest = await statIfPresent(path)
    if (latest?.ino !== info.ino || latest.mtimeMs !== info.mtimeMs || !stale()) return false
    if (await readFile(path, 'utf8').catch(() => null) !== record) return false
    await unlink(path)
    log('removed stale installation lock', path)
    return true
  } finally { await unlink(claim).catch(() => {}) }
}

export async function packageReady(manifest, version, entry, executable = false) {
  try {
    if (JSON.parse(await readFile(manifest, 'utf8')).version !== version) return false
    if (!(await stat(entry)).isFile()) return false
    await access(entry, executable ? constants.X_OK : constants.R_OK)
    return true
  } catch { return false }
}

export async function integrationReady(manifest) {
  try {
    const pkg = JSON.parse(await readFile(manifest, 'utf8'))
    return pkg.name === '@kode/dsh' && (await stat(join(dirname(manifest), 'src', 'host.js'))).isFile()
  } catch { return false }
}

// Move only dependency trees, on the same filesystem. A renamed cache can be
// inspected or restored, including unexpected files placed there by the user.
export async function quarantineDependencies(directory, log) {
  const info = await statIfPresent(directory)
  if (!info?.isDirectory() || info.isSymbolicLink()) return false
  const install = join(directory, 'node_modules')
  if (!await statIfPresent(install)) return false
  const quarantine = await mkdtemp(join(directory, '.kode-dependencies-'))
  await rename(install, join(quarantine, basename(install)))
  log('quarantined damaged dependency cache', quarantine)
  return true
}

export const missingRegistryPackage = text => /\b(?:E404|ERR_PNPM_FETCH_404|404 Not Found)\b|\b(?:E403|ERR_PNPM_FETCH_403)\b/i.test(text)
export const damagedPlugin = text => /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot (?:find module|find package)|ERR_PNPM_(?:BROKEN_LOCKFILE|UNEXPECTED_STORE|MODULES_BREAKING_CHANGE)|invalid module format|(?:plugin|node_modules)[^\n]*(?:corrupt|damaged|invalid manifest)/i.test(text)

export async function installWithRegistryFallback(run, args, log) {
  try { await run('npm', args) }
  catch (error) {
    if (error.name === 'AbortError' || !missingRegistryPackage(error.output ?? '')) throw error
    log('configured npm registry could not serve the package; retrying once against the public registry')
    await run('npm', [...args, '--registry=https://registry.npmjs.org', '--@deepseek-ai:registry=https://registry.npmjs.org'])
  }
}

function stylesheetPaths(html) {
  const attr = (tag, name) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find(value => value !== undefined)
  return [...html.matchAll(/<link\b[^>]*>/gi)].map(([tag]) =>
    attr(tag, 'rel')?.toLowerCase().split(/\s+/).includes('stylesheet') ? attr(tag, 'href')?.replace(/&amp;/g, '&') : null
  ).filter(Boolean)
}

export async function probeLocalStyles(raw, { signal, timeout = 3500 } = {}) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new Error('DSH health probe requires a loopback URL')
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.throwIfAborted()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, timeout)
  const cookies = new Map()
  const fetchLocal = (target, method) => new Promise((resolve, reject) => {
    // An explicit agent without proxyEnv keeps this local even under NODE_USE_ENV_PROXY.
    const req = request(target, { method, signal: controller.signal, agent: false,
      headers: { cookie: [...cookies.values()].join('; ') } }, res => {
      for (const header of res.headers['set-cookie'] ?? []) {
        const pair = header.split(';', 1)[0]
        cookies.set(pair.split('=', 1)[0], pair)
      }
      const chunks = []
      let size = 0
      res.on('data', data => {
        size += data.length
        if (size > 1024 * 1024) req.destroy(new Error('DSH index exceeds health probe limit'))
        else chunks.push(data)
      })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end()
  })
  const read = async (target, method) => {
    for (let i = 0; i < 4; i++) {
      if (target.origin !== url.origin || target.username || target.password) throw new Error('DSH health probe refused a cross-origin redirect')
      const response = await fetchLocal(target, method)
      if (response.status < 300 || response.status >= 400 || !response.headers.location) return response
      target = new URL(response.headers.location, target)
    }
    throw new Error('DSH health probe exceeded the redirect limit')
  }
  try {
    const page = await read(url, 'GET')
    if (page.status !== 200 || !/^text\/html\b/i.test(page.headers['content-type'] ?? '')) {
      throw new Error(`DSH index health check failed (HTTP ${page.status})`)
    }
    const links = stylesheetPaths(page.body).map(href => new URL(href, url)).filter(target => target.origin === url.origin)
    await Promise.all([...new Map(links.map(link => [link.href, link])).values()].slice(0, 16).map(async link => {
      const css = await read(link, 'HEAD')
      if (css.status !== 200 || !/^text\/css\b/i.test(css.headers['content-type'] ?? '')) {
        throw new Error(`DSH stylesheet health check failed (HTTP ${css.status})`)
      }
    }))
    return { stylesheets: Math.min(links.length, 16) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
