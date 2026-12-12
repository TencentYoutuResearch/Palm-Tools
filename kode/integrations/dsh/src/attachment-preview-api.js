/** Serve phone attachments for inline chat previews, confined to the upload root. */
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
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

async function serve(req, res, path, mime, roots, limit = Infinity) {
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
    'content-length': end - start + 1,
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  })
  if (req.method === 'HEAD' || size === 0) return res.end()
  await pipeline(createReadStream(path, { start, end }), res).catch(() => res.destroy())
}

export function registerWorkspacePreviewApi(ctx, sessionCwd, backend) {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/fs/media',
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return res.writeHead(403).end()
      if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
      const query = new URL(req.url, 'http://localhost').searchParams
      const path = query.get('path')
      const sessionId = query.get('session_id')
      const cwd = await sessionCwd(sessionId)
      if (path && !cwd && /^\d+$/.test(sessionId ?? '') && attachmentMime(path)) {
        try {
          return await pipeMedia(req, res, backend, `/api/v1/sessions/${sessionId}/media?${new URLSearchParams({ path })}`)
        } catch { return res.writeHead(502).end() }
      }
      if (!path || !cwd || !isAbsolute(cwd)) return res.writeHead(404).end()
      const workspace = await realpath(cwd).catch(() => null)
      if (!workspace) return res.writeHead(404).end()
      const target = resolve(workspace, path)
      const media = attachmentMime(target)
      const mime = media ?? (/\.(?:html?|md|markdown|txt)$/i.test(target) ? 'text/plain; charset=utf-8' : null)
      if (!mime) return res.writeHead(415).end()
      const uploads = await realpath(join(tmpdir(), ROOT_NAME)).catch(() => null)
      return serve(req, res, target, mime, [workspace, uploads], media ? Infinity : 4 * 1024 * 1024)
    },
  })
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
