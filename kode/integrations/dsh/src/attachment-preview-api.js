import { matchesPublicSessionId } from './session-tree-link.js'
/** Serve phone attachments for inline chat previews, confined to the upload root. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, opendir, readdir, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { workspaceArchive } from './workspace-archive.js'
import { mergeVary, pipeMedia } from './nodes-api.js'
import { admitHostRequest } from './host-admission.js'
import { openHtmlInBrowser } from './html-opener.js'

const ROOT_NAME = 'kode-attachments'
const HTML = /\.html?$/i
const SENSITIVE_DIR = /(?:^|[\\/])\.(?:ssh|gnupg|aws|azure|kube)(?:[\\/]|$)/i
const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/
const NAME = /^[A-Za-z0-9._-]{1,180}$/
const IMAGE_MIMES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', avif: 'image/avif',
}
const VIDEO_MIMES = {
  mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', webm: 'video/webm', '3gp': 'video/3gpp',
}

export function attachmentMime(name) {
  const dot = name.lastIndexOf('.')
  const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
  if (Object.hasOwn(IMAGE_MIMES, ext)) return IMAGE_MIMES[ext]
  return Object.hasOwn(VIDEO_MIMES, ext) ? VIDEO_MIMES[ext] : null
}

/** Only the last two path components are used; the prefix is never trusted. */
export function attachmentTarget(name, uploadId, root = join(tmpdir(), ROOT_NAME)) {
  if (!UPLOAD_ID.test(uploadId ?? '') || !NAME.test(name ?? '')) return null
  if (name === '.' || name === '..' || name.includes('..')) return null
  const mime = attachmentMime(name)
  if (!mime) return null
  const path = resolve(root, uploadId, name)
  if (!path.startsWith(resolve(root) + sep)) return null
  return { path, mime }
}

function parseByteRange(header, size) {
  if (typeof header !== 'string') return { kind: 'ignore' }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return { kind: 'ignore' }
  if (!match[1]) {
    const suffix = Number(match[2])
    if (suffix <= 0 || size <= 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', start: Math.max(size - suffix, 0), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (match[2] && start > end) return { kind: 'ignore' }
  if (start >= size) return { kind: 'unsatisfiable' }
  return { kind: 'range', start, end: Math.min(end, size - 1) }
}

export function rangeOf(header, size) {
  const parsed = parseByteRange(header, size)
  return parsed.kind === 'range' ? { start: parsed.start, end: parsed.end } : null
}

function revalidationHeaders(req, info, variant, existingVary) {
  const tag = `"${info.dev}-${info.ino}-${info.size}-${info.mtimeMs}-${variant}"`
  const headers = {
    'cache-control': 'private, max-age=0, must-revalidate',
    'x-content-type-options': 'nosniff',
    etag: 'W/' + tag,
    vary: mergeVary(existingVary, 'Authorization'),
  }
  const matches = req.headers['if-none-match']?.split(',').some(value => {
    const token = value.trim()
    return token === '*' || token.replace(/^W\//, '') === tag
  })
  return { headers, matches }
}

async function serve(req, res, path, mime, roots, limit = Infinity, disposition, signal, exactPath = null) {
  let info, file
  try {
    path = await realpath(path)
    if (signal?.aborted) return
    if ((exactPath && path !== exactPath)
      || (roots && !roots.some(root => root && path.startsWith(root + (root.endsWith(sep) ? '' : sep))))) {
      res.writeHead(403).end()
      return
    }
    if (!(await stat(path)).isFile()) throw new Error('File unavailable')
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    info = await file.stat()
    if (!info.isFile() || info.size > limit) throw new Error('File unavailable')
  } catch {
    await file?.close().catch(() => {})
    if (!signal?.aborted) res.writeHead(404).end()
    return
  }
  if (signal?.aborted) return file.close()
  const { size } = info
  const parsedRange = req.headers.range === undefined ? { kind: 'ignore' } : parseByteRange(req.headers.range, size)
  const range = parsedRange.kind === 'range' ? parsedRange : null
  const headers = {
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  }
  if (signal && !disposition) {
    const validation = revalidationHeaders(req, info, 'media', headers.vary)
    Object.assign(headers, validation.headers)
    if (validation.matches) {
      await file.close()
      return res.writeHead(304, headers).end()
    }
  }
  if (parsedRange.kind === 'unsatisfiable') {
    await file.close()
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end()
    return
  }
  const start = range?.start ?? 0, end = range?.end ?? size - 1
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'content-type': mime,
    ...(disposition ? { 'content-disposition': disposition } : {}),
    'content-length': end - start + 1,
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  })
  if (req.method === 'HEAD' || size === 0) { await file.close(); return res.end() }
  await pipeline(file.createReadStream({ start, end }), res).catch(() => res.destroy())
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readOpenBody(req) {
  const chunks = []
  let size = 0
  // Keep the socket alive for the 413 response if we stop reading early.
  for await (const chunk of req.iterator?.({ destroyOnReturn: false }) ?? req) {
    size += Buffer.byteLength(chunk)
    if (size > 16 * 1024) throw Object.assign(new Error('Request too large'), { status: 413 })
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Walk ancestors and descendants separately. A sibling must not grant a root.
export async function previewSessionLineage(sessionId, links, readSession, nodeId, { signal, descendantReader } = {}) {
  const localLinks = Object.entries(links).filter(([, link]) =>
    [link.child_node_id, link.parent_node_id].every(node => !node || node === nodeId))
  const visited = new Set()
  const read = async (id, reader = readSession) => {
    signal?.throwIfAborted()
    if (!id || visited.has(id) || visited.size >= 256) return null
    const session = await reader(id, signal)
    signal?.throwIfAborted()
    if (!session) return null
    const row = { id, ...session }
    if ([id, ...(row.aliases ?? [])].some(alias => visited.has(alias))) return null
    for (const alias of [id, ...(row.aliases ?? [])]) visited.add(alias)
    return row
  }
  const start = await read(sessionId)
  if (!start) return { ancestry: [], related: [] }
  const keys = row => new Set([row.id, ...(row.aliases ?? [])])
  const stableKeys = names => [...names].filter(key => !/^kode:runtime:gui:\d+$/.test(key))
  const ancestry = [start], descendants = [start]
  for (let row = start; row;) {
    signal?.throwIfAborted()
    const names = keys(row)
    const link = (localLinks.find(([child]) => names.has(child))
      ?? localLinks.find(([child, link]) => names.has(String(link.child_id ?? ''))
        && matchesPublicSessionId(child, link.child_id, stableKeys(names))))?.[1]
    row = await read(String(link?.parent ?? link?.parent_id ?? row.parent ?? '').replace(/^kode:runtime:gui:/, ''))
    if (row) ancestry.push(row)
  }
  const readDescendant = descendantReader ? await descendantReader(ancestry) : readSession
  signal?.throwIfAborted()
  if (!readDescendant) return { ancestry, related: ancestry }
  for (const row of descendants) {
    signal?.throwIfAborted()
    const names = keys(row)
    for (const [child, link] of localLinks) {
      signal?.throwIfAborted()
      if (!names.has(link.parent) && !(names.has(String(link.parent_id ?? ''))
        && matchesPublicSessionId(link.parent, link.parent_id, stableKeys(names)))) continue
      const descendant = await read(String(child).replace(/^kode:runtime:gui:/, ''), readDescendant)
      if (descendant) descendants.push(descendant)
    }
  }
  return { ancestry, related: [...ancestry, ...descendants.slice(1)] }
}

async function projectSearchRoots(home) {
  const projects = join(home, 'Projects')
  const entries = await readdir(projects, { withFileTypes: true }).catch(() => [])
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  return [projects, ...directories.map(name => join(projects, name))]
}

function contains(root, candidate) {
  return candidate === root || candidate.startsWith(root + (root.endsWith(sep) ? '' : sep))
}

// Check the resolved file against fixed paths under the real home. A symlink
// replacing an artifact directory must not make its destination a trusted root.
async function htmlArtifactRoots(home, worktreeRoot) {
  const base = await realpath(home).catch(() => null)
  if (!base) return []
  const dirs = ['.gemini', '.kode', '.claude', '.codex', '.dsh', '.local/share/kode/worktrees']
    .map(dir => join(base, dir))
  if (!worktreeRoot || !isAbsolute(worktreeRoot)) return dirs
  const [root, temp] = await Promise.all([worktreeRoot, tmpdir()].map(dir => realpath(dir).catch(() => null)))
  // A broad worktree setting must not grant the entire home or temp directory.
  if (root && temp && !contains(root, base) && !contains(root, temp)) dirs.push(root)
  return dirs
}

function sameOrigin(req) {
  const site = req.headers['sec-fetch-site']
  if (site && site !== 'same-origin') return false
  // Older authenticated carriers may not supply browser fetch metadata.
  const { origin, host } = req.headers
  return !origin || origin === `${req.socket?.encrypted ? 'https' : 'http'}://${host}`
}

export function registerWorkspacePreviewApi(ctx, readSession, backend, registeredRoots = async () => [], { home = homedir(), openBrowser, openExternal } = {}) {
  const open = openBrowser ?? openExternal ?? openHtmlInBrowser
  const routes = ['media', 'stat', 'list', 'download', 'archive', 'open-external'].map(action => ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/fs/' + action,
    handler: async (req, res, peer) => {
      const controller = new AbortController()
      const { signal } = controller
      res.once('close', () => { if (!res.writableEnded) controller.abort() })
      const external = action === 'open-external'
      const fail = (status, error) => {
        if (signal.aborted) return
        return external ? send(res, status, { error }) : res.writeHead(status).end()
      }
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return fail(403, '仅主机所有者可以打开本地文件')
      const query = new URL(req.url, 'http://localhost').searchParams
      if (query.has('node_id') || query.has('device_id')) return fail(404, '仅支持打开本机文件')
      let path, sessionId
      if (external) {
        if (req.method !== 'POST') return res.writeHead(405).end()
        if (!sameOrigin(req)) return fail(403, '仅允许同源请求打开本地文件')
        let body
        try {
          body = await readOpenBody(req)
        } catch (error) {
          if (signal.aborted) return
          if (error.status === 413) {
            res.writeHead(413, { connection: 'close' }).end()
            req.destroy?.()
            return
          }
          return res.writeHead(400).end()
        }
        path = body?.path
        if (typeof path !== 'string' || !path.trim() || /[\u0000-\u001f]/.test(path)) return fail(404, '本地文件路径无效')
        if ('node_id' in body || 'device_id' in body) return fail(404, '仅支持打开本机文件')
        const id = body.session_id ?? body.sessionId
        if (typeof id !== 'string' && typeof id !== 'number') return fail(404, '缺少有效的会话 ID')
        sessionId = String(id)
      } else {
        if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
        path = query.get('path')
        sessionId = query.get('session_id')
      }
      if (!path || !sessionId?.trim()) return fail(404, '缺少文件路径或会话 ID')
      const homeRelative = /^~[\\/]/.test(path)
      const relative = !isAbsolute(path) && !homeRelative
      const htmlPath = HTML.test(path)
      const hasTraversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)
      const htmlRequest = external || ((action === 'stat' || action === 'download') && htmlPath)
      const absoluteHtml = htmlRequest && !relative && htmlPath
      if (htmlRequest && /^[\\/]{2}/.test(path)) return fail(404, '仅支持打开本机文件')
      // Absolute HTML probes and artifact downloads use the same Host policy as open-external, even for numeric sessions.
      const native = !absoluteHtml && typeof backend?.call === 'function' && /^\d+$/.test(sessionId)
      if (native && action === 'media') {
        try {
          return await pipeMedia(req, res, backend, `/api/v1/sessions/${sessionId}/media?${new URLSearchParams({ path })}`)
        } catch { return res.writeHead(502).end() }
      }
      if (native && (action === 'download' || action === 'archive')) {
        try {
          return await pipeMedia(req, res, backend, `/api/v1/sessions/${sessionId}/fs-${action}?${new URLSearchParams({ path })}`, true)
        } catch { return res.writeHead(502).end() }
      }
      if (native && (action === 'stat' || action === 'list')) {
        try {
          const value = await backend.call(`/api/v1/sessions/${sessionId}/fs-${action}?${new URLSearchParams({ path })}`, undefined, signal)
          if (signal.aborted) return
          return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(req.method === 'HEAD' ? undefined : JSON.stringify(value))
        } catch (error) {
          if (signal.aborted) return
          return res.writeHead([400, 401, 403, 404, 413, 415].includes(error.status) ? error.status : 502).end()
        }
      }
      let session
      try {
        session = await readSession(sessionId, signal)
      } catch (error) {
        if (signal.aborted) return
        throw error
      }
      if (signal.aborted) return
      if (session?.remote) return fail(404, '仅支持打开本机会话的文件')
      const cwd = typeof session === 'string' ? session : session?.cwd
      const hasCwd = typeof cwd === 'string' && isAbsolute(cwd)
      if (!hasCwd && !absoluteHtml) return fail(404, '找不到会话工作目录，请使用本机 HTML 文件的绝对路径')
      const workspace = hasCwd ? await realpath(cwd).catch(() => null) : null
      const uploads = await realpath(join(tmpdir(), ROOT_NAME)).catch(() => null)
      const absolute = relative ? null : homeRelative ? join(home, path.slice(2)) : resolve(path)
      let roots = [workspace, uploads].filter(Boolean)
      let scope = [], unrestricted = false
      let canonical, info, artifactRoots = null
      async function tryPaths(paths, resolvedTarget = false) {
        for (const target of paths) {
          if (htmlRequest && !sameOrigin(req) && !unrestricted && !roots.some(root => contains(root, target))) return 403
          const resolved = resolvedTarget ? target : await realpath(target).catch(() => null)
          if (signal.aborted) return
          if (!resolved) continue
          if (htmlRequest && (SENSITIVE_DIR.test(target) || SENSITIVE_DIR.test(resolved))) return 403
          const inScope = unrestricted || roots.some(root => contains(root, resolved))
          if (action === 'download' && hasTraversal && (!inScope || !hasCwd)) return hasCwd ? 403 : 404
          let allowedRoots = null
          if (!inScope) {
            if (!absoluteHtml) return hasCwd ? 403 : 404
            allowedRoots = await htmlArtifactRoots(home, scope.worktreeRoot)
            if (signal.aborted) return
            if (!allowedRoots.some(root => contains(root, resolved))) return hasCwd ? 403 : 404
          }
          const metadata = await stat(resolved).catch(() => null)
          if (signal.aborted) return
          if (external || !inScope || !hasCwd) {
            if (!metadata?.isFile()) return 404
            if (!htmlPath || !HTML.test(resolved)) return 415
          }
          if (metadata?.isDirectory() || metadata?.isFile()) {
            canonical = resolved
            info = metadata
            artifactRoots = allowedRoots
            return 200
          }
        }
        return 404
      }
      // Relative lookup starts in the workspace. Uploads and registered roots
      // retain their scope-dependent precedence when that candidate misses.
      let result
      if (!htmlRequest && action !== 'list' && hasCwd && !signal.aborted) {
        const target = relative ? workspace && resolve(workspace, path) : absolute
        const resolved = target && await realpath(target).catch(() => null)
        const allowed = relative ? [workspace].filter(Boolean) : roots
        if (resolved && allowed.some(root => contains(root, resolved))) {
          result = await tryPaths([resolved], true)
        }
      }
      if (signal.aborted) return
      // Directory navigation depends on whether the partner can go above a root.
      if (result !== 200) {
        scope = await registeredRoots(sessionId, cwd, signal, { relative }).catch(() => [])
        if (signal.aborted) return
        unrestricted = scope.localPartner === true
        const registered = Array.isArray(scope) ? scope : scope.roots ?? []
        roots = [workspace, ...(unrestricted ? [] : [uploads]),
          ...(await Promise.all(registered.filter(isAbsolute).map(root => realpath(root).catch(() => null))))].filter(Boolean)
        if (signal.aborted) return
        const candidates = relative ? [...new Set(roots)].map(root => resolve(root, path)) : [absolute]
        result = await tryPaths(candidates)
      } else if (relative) {
        roots = [workspace]
      }
      if (!signal.aborted && result === 404 && relative && unrestricted) {
        result = await tryPaths((await projectSearchRoots(home)).map(root => resolve(root, path)))
      }
      if (signal.aborted) return
      if (result === 403) return fail(403, '文件不在允许访问的本机目录内')
      if (result === 415) return fail(415, '仅支持打开本地 .html 或 .htm 文件')
      if (result !== 200) return fail(404, '找不到可访问的本地 HTML 文件')
      if (artifactRoots && !sameOrigin(req)) return fail(403, '仅允许同源请求打开本地文件')
      if (external) {
        try {
          await open(canonical)
        } catch { return fail(500, '在外部浏览器打开 HTML 文件失败') }
        if (signal.aborted) return
        return send(res, 200, { ok: true, path: canonical })
      }
      if (action !== 'media') {
        try {
          if (action === 'archive') {
            if (!info.isDirectory()) return res.writeHead(404).end()
            if (dirname(canonical) === canonical) return res.writeHead(403).end()
            const archive = await workspaceArchive(canonical)
            if (signal.aborted) return
            if (!archive) return res.writeHead(413).end()
            const filename = encodeURIComponent((basename(canonical) || 'workspace') + '.zip').replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
            return res.writeHead(200, {
              'content-type': 'application/zip',
              'content-disposition': "attachment; filename*=UTF-8''" + filename,
              'content-length': archive.length,
              'cache-control': 'private, no-store',
              'x-content-type-options': 'nosniff',
            }).end(req.method === 'HEAD' ? undefined : archive)
          }
          if (action === 'download') {
            if (!info.isFile()) return res.writeHead(404).end()
            const filename = encodeURIComponent(basename(canonical)).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
            return serve(req, res, canonical, 'application/octet-stream', unrestricted ? null : artifactRoots ?? roots, Infinity, "attachment; filename*=UTF-8''" + filename, signal, artifactRoots ? canonical : null)
          }
          const describe = (name, directory, size) => {
            const mime = directory ? null : attachmentMime(name)
            return { name, kind: directory ? 'directory' : mime?.split('/')[0] ?? 'file', size, mime }
          }
          let result = { ...describe(basename(canonical), info.isDirectory(), info.size), absolutePath: canonical }
          if (action === 'list') {
            if (!info.isDirectory()) return res.writeHead(404).end()
            const entries = []
            let scanned = 0
            for await (const entry of await opendir(canonical)) {
              if (signal.aborted) return
              if (++scanned > 2000) return res.writeHead(413).end()
              if (!entry.isDirectory() && !entry.isFile()) continue
              const child = await stat(join(canonical, entry.name)).catch(() => null)
              entries.push(describe(entry.name, entry.isDirectory(), child?.size ?? null))
            }
            result = { entries, atRoot: dirname(canonical) === canonical || (!unrestricted && roots.includes(canonical)) }
          }
          if (signal.aborted) return
          const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' }
          if (action === 'stat' && info.isFile()) {
            const pathTag = createHash('sha256').update(canonical).digest('base64url')
            const validation = revalidationHeaders(req, info, pathTag, headers.vary)
            Object.assign(headers, validation.headers)
            if (validation.matches) return res.writeHead(304, headers).end()
          }
          return res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : JSON.stringify(result))
        } catch { return fail(404) }
      }
      const media = attachmentMime(canonical)
      const mime = media ?? (/\.(?:html?|md|markdown|txt)$/i.test(canonical) ? 'text/plain; charset=utf-8' : null)
      if (!mime) return res.writeHead(415).end()
      return serve(req, res, canonical, mime, unrestricted ? null : roots, media ? Infinity : 4 * 1024 * 1024, undefined, signal)
    },
  }))
  return () => { for (const dispose of routes.reverse()) dispose() }
}

export function registerAttachmentPreviewApi(ctx, deps = {}) {
  const root = deps.root ?? join(tmpdir(), ROOT_NAME)
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/attachment',
    handler: async (req, res, peer) => {
      const controller = new AbortController()
      const { signal } = controller
      res.once?.('close', () => { if (!res.writableEnded) controller.abort() })
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET required' })
      const query = new URL(req.url, 'http://localhost').searchParams
      const id = query.get('upload_id'), name = query.get('name')
      if (!id || !name) return send(res, 400, { error: 'Invalid attachment' })
      const target = attachmentTarget(name, id, root)
      if (!target) return send(res, 400, { error: 'Unsupported attachment' })
      const canonicalRoot = await realpath(root).catch(() => null)
      if (signal.aborted) return
      if (!canonicalRoot) return send(res, 404, { error: 'Attachment unavailable' })
      return serve(req, res, target.path, target.mime, [canonicalRoot], Infinity, undefined, signal)
    },
  })
}
