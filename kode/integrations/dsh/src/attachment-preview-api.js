/** Serve phone attachments for inline chat previews, confined to the upload root. */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { admitHostRequest } from './host-admission.js'

const ROOT_NAME = 'kode-attachments'
const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/
const NAME = /^[A-Za-z0-9._-]{1,180}$/
const IMAGE_MIMES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
}
const VIDEO_MIMES = {
  mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', webm: 'video/webm', '3gp': 'video/3gpp',
}
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024

export function attachmentMime(name) {
  const dot = name.lastIndexOf('.')
  const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
  return IMAGE_MIMES[ext] ?? VIDEO_MIMES[ext] ?? null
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

function rangeOf(header, size) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header ?? '')
  if (!match) return null
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start >= 0 && start <= end && start < size ? { start, end } : null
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
      let size
      try {
        const info = await stat(target.path)
        if (!info.isFile() || info.size > MAX_PREVIEW_BYTES) return send(res, 404, { error: 'Attachment unavailable' })
        size = info.size
      } catch { return send(res, 404, { error: 'Attachment unavailable' }) }
      const range = req.method === 'GET' ? rangeOf(req.headers.range, size) : null
      const start = range?.start ?? 0, end = range?.end ?? size - 1
      res.writeHead(range ? 206 : 200, {
        'content-type': target.mime,
        'content-length': end - start + 1,
        ...(range ? { 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' } : {}),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      })
      if (req.method === 'HEAD') return res.end()
      const stream = createReadStream(target.path, { start, end })
      stream.on('error', () => res.destroy())
      stream.pipe(res)
    },
  })
}
