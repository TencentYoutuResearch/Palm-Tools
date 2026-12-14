/** Serve phone attachments for inline chat previews, confined to the upload root. */
import { createReadStream } from 'node:fs'
import { opendir, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { workspaceArchive } from './workspace-archive.js'
import { pipeMedia } from './nodes-api.js'
import { admitHostRequest } from './host-admission.js'

const ROOT_NAME = 'kode-attachments'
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

export function rangeOf(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!match || (!match[1] && !match[2])) return null
  const first = Number(match[1]), last = Number(match[2])
  const start = match[1] ? first : Math.max(size - last, 0)
  const end = !match[1] || !match[2] ? size - 1 : Math.min(last, size - 1)
  return start <= end && start < size ? { start, end } : null
}

async function serve(req, res, path, mime, roots, limit = Infinity, disposition) {
  let size
  try {
    path = await realpath(path)
    if (!roots.some(root => root && path.startsWith(root + (root.endsWith(sep) ? '' : sep)))) {
      res.writeHead(403).end()
      return
    }
    const info = await stat(path)
    if (!info.isFile() || info.size > limit) throw new Error('File unavailable')
    size = info.size
  } catch {
    res.writeHead(404).end()
    return
  }
  const range = req.headers.range === undefined ? null : rangeOf(req.headers.range, size)
  const headers = {
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  }
  if (req.headers.range !== undefined && !range) {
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
  if (req.method === 'HEAD' || size === 0) return res.end()
  await pipeline(createReadStream(path, { start, end }), res).catch(() => res.destroy())
}

// Walk ancestors and descendants separately. A sibling must not grant a root.
export async function previewSessionLineage(sessionId, links, readSession, nodeId) {
  const localLinks = Object.entries(links).filter(([, link]) =>
    [link.child_node_id, link.parent_node_id].every(node => !node || node === nodeId))
  const visited = new Set()
  const read = async id => {
    if (!id || visited.has(id) || visited.size >= 256) return null
    const row = { id, ...await readSession(id) }
    if ([id, ...(row.aliases ?? [])].some(alias => visited.has(alias))) return null
    for (const alias of [id, ...(row.aliases ?? [])]) visited.add(alias)
    return row
  }
  const start = await read(sessionId)
  if (!start) return { ancestry: [], related: [] }
  const keys = row => new Set([row.id, ...(row.aliases ?? [])])
  const ancestry = [start], descendants = [start]
  for (let row = start; row;) {
    const names = keys(row)
    const link = localLinks.find(([child, link]) => names.has(child) || names.has(String(link.child_id ?? '')))?.[1]
    row = await read(String(link?.parent ?? link?.parent_id ?? row.parent ?? '').replace(/^kode:runtime:gui:/, ''))
    if (row) ancestry.push(row)
  }
  for (const row of descendants) {
    const names = keys(row)
    for (const [child, link] of localLinks) {
      if (!names.has(link.parent) && !names.has(String(link.parent_id ?? ''))) continue
      const descendant = await read(String(child).replace(/^kode:runtime:gui:/, ''))
      if (descendant) descendants.push(descendant)
    }
  }
  return { ancestry, related: [...ancestry, ...descendants.slice(1)] }
}

export function registerWorkspacePreviewApi(ctx, sessionCwd, backend, registeredRoots = async () => []) {
  const routes = ['media', 'stat', 'list', 'download', 'archive'].map(action => ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/fs/' + action,
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return res.writeHead(403).end()
      if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
      const query = new URL(req.url, 'http://localhost').searchParams
      const path = query.get('path')
      const sessionId = query.get('session_id')
      const native = typeof backend?.call === 'function' && /^\d+$/.test(sessionId ?? '')
      const cwd = native ? null : await sessionCwd(sessionId)
      if (action === 'media' && path && native && attachmentMime(path)) {
        try {
          return await pipeMedia(req, res, backend, `/api/v1/sessions/${sessionId}/media?${new URLSearchParams({ path })}`)
        } catch { return res.writeHead(502).end() }
      }
      if (path && native && (action === 'download' || action === 'archive')) {
        try {
          return await pipeMedia(req, res, backend, `/api/v1/sessions/${sessionId}/fs-${action}?${new URLSearchParams({ path })}`, true)
        } catch { return res.writeHead(502).end() }
      }
      if (path && native && (action === 'stat' || action === 'list')) {
        try {
          const value = await backend.call(`/api/v1/sessions/${sessionId}/fs-${action}?${new URLSearchParams({ path })}`)
          return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(req.method === 'HEAD' ? undefined : JSON.stringify(value))
        } catch { return res.writeHead(404).end() }
      }
      if (path && native && action === 'media') return res.writeHead(415).end()
      if (!path || !cwd || !isAbsolute(cwd)) return res.writeHead(404).end()
      const workspace = await realpath(cwd).catch(() => null)
      if (!workspace) return res.writeHead(404).end()
      const relative = !isAbsolute(path) && !/^~[\\/]/.test(path)
      const target = resolve(workspace, /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path)
      const uploads = await realpath(join(tmpdir(), ROOT_NAME)).catch(() => null)
      const roots = [workspace, uploads].filter(Boolean)
      const contains = (root, candidate) => candidate === root || candidate.startsWith(root + (root.endsWith(sep) ? '' : sep))
      let canonical = await realpath(target).catch(() => null)
      if (canonical ? !roots.some(root => contains(root, canonical)) : relative) {
        const registered = await registeredRoots(sessionId, cwd).catch(() => [])
        roots.push(...(await Promise.all(registered.filter(isAbsolute).map(root => realpath(root).catch(() => null)))).filter(Boolean))
      }
      if (!canonical && relative) {
        for (const root of new Set(roots)) {
          canonical = await realpath(resolve(root, path)).catch(() => null)
          if (canonical) break
        }
      }
      if (!canonical) return res.writeHead(404).end()
      if (!roots.some(root => contains(root, canonical))) return res.writeHead(403).end()
      if (action !== 'media') {
        try {
          const info = await stat(canonical)
          if (!info.isDirectory() && !info.isFile()) return res.writeHead(404).end()
          if (action === 'archive') {
            if (!info.isDirectory()) return res.writeHead(404).end()
            const archive = await workspaceArchive(canonical)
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
            return serve(req, res, canonical, 'application/octet-stream', roots, Infinity, "attachment; filename*=UTF-8''" + filename)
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
              if (++scanned > 2000) return res.writeHead(413).end()
              if (!entry.isDirectory() && !entry.isFile()) continue
              const child = await stat(join(canonical, entry.name)).catch(() => null)
              entries.push(describe(entry.name, entry.isDirectory(), child?.size ?? null))
            }
            result = { entries, atRoot: roots.includes(canonical) }
          }
          return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(req.method === 'HEAD' ? undefined : JSON.stringify(result))
        } catch { return res.writeHead(404).end() }
      }
      const media = attachmentMime(canonical)
      const mime = media ?? (/\.(?:html?|md|markdown|txt)$/i.test(canonical) ? 'text/plain; charset=utf-8' : null)
      if (!mime) return res.writeHead(415).end()
      return serve(req, res, canonical, mime, roots, media ? Infinity : 4 * 1024 * 1024)
    },
  }))
  return () => { for (const dispose of routes.reverse()) dispose() }
}

export function registerAttachmentPreviewApi(ctx, deps = {}) {
  const root = deps.root ?? join(tmpdir(), ROOT_NAME)
  const send = (res, status, value) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/attachment',
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET required' })
      const query = new URL(req.url, 'http://localhost').searchParams
      const id = query.get('upload_id'), name = query.get('name')
      if (!id || !name) return send(res, 400, { error: 'Invalid attachment' })
      const target = attachmentTarget(name, id, root)
      if (!target) return send(res, 400, { error: 'Unsupported attachment' })
      const canonicalRoot = await realpath(root).catch(() => null)
      if (!canonicalRoot) return send(res, 404, { error: 'Attachment unavailable' })
      return serve(req, res, target.path, target.mime, [canonicalRoot])
    },
  })
}
