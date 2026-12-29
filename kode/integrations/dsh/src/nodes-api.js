import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { admitHostRequest } from './host-admission.js'

// Only the node-directory session surface is exposed to the Client. Anything
// outside this shape (including encoded separators) must never reach the
// backend path builder.
const SESSION_GET_OPS = new Set(['history', 'transcript', 'stream', 'media', 'fs-stat', 'fs-list', 'fs-download', 'fs-archive'])
const SESSION_POST_OPS = new Set(['input', 'interrupt', 'answer', 'plan_response', 'mode', 'model'])
const SESSION_QUERY_KEYS = ['from', 'limit', 'before', 'after_seq']
const PREFIX = '/api/kode/nodes'

async function readJsonBody(req, limit = 65536) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (Buffer.byteLength(body) > limit) throw Object.assign(new Error('Request too large'), { status: 413 })
  }
  return body.trim() ? JSON.parse(body) : {}
}

/** Canonicalize one path segment: decode once, reject traversal, re-encode. */
function segment(raw) {
  let value
  try { value = decodeURIComponent(raw) } catch { return null }
  if (!value || value === '.' || value === '..' || /[/\\?#]/.test(value)) return null
  return encodeURIComponent(value)
}

function sessionPath(tail, method) {
  if (method === 'GET' && (tail === 'backends' || tail === 'workspaces')) return tail
  const parts = tail.split('/')
  if (parts[0] !== 'sessions' || parts.length > 3) return null
  if (parts.length === 3) {
    const allowed = method === 'GET' ? SESSION_GET_OPS : method === 'POST' ? SESSION_POST_OPS : null
    if (!allowed?.has(parts[2])) return null
  } else if (parts.length === 2 && method !== 'GET') return null
  const encoded = parts.map(segment)
  return encoded.every(Boolean) ? encoded.join('/') : null
}

function nodeErrorResponse(error, defaultStatus, defaultMessage) {
  if (error.status === 404 && error.endpointMissing) {
    return [503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', error: '当前 Kode 服务版本较旧，需要更新并重启。' }]
  }
  // BackendClient's AbortSignal.timeout rejects with a TimeoutError DOMException
  // carrying no status. Surface it as a retryable gateway timeout instead of
  // HTTP 400 with the raw English DOMException message.
  if (error.name === 'TimeoutError') {
    return [504, { code: 'KODE_NODE_REQUEST_TIMEOUT', error: '读取远端节点超时，请重试。' }]
  }
  return [error.status ?? defaultStatus, {
    code: error.code,
    error: error.message || defaultMessage,
  }]
}

/**
 * Pipes a node session's SSE stream to the Client until either side closes.
 * Replaces history polling: the Host keeps one upstream per open view.
 */
async function pipeStream(req, res, backend, path) {
  const abort = new AbortController()
  const close = () => abort.abort()
  req.on?.('close', close)
  res.on?.('close', close)
  try {
    const body = await backend.stream(path, abort.signal)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    for await (const chunk of body) {
      if (abort.signal.aborted) break
      res.write(chunk)
    }
  } catch (error) {
    if (abort.signal.aborted) return
    if (!res.headersSent) {
      const [status, payload] = nodeErrorResponse(error, 502, '节点事件流不可用')
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify(payload))
    }
  } finally {
    req.off?.('close', close)
    res.off?.('close', close)
  }
  res.end()
}

const VARY_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export function mergeVary(existing, ...required) {
  const seen = new Set()
  const tokens = []
  for (const source of [existing, ...required]) {
    if (!source) continue
    for (const raw of String(source).split(',')) {
      const token = raw.trim()
      if (!token) continue
      if (token === '*') return '*'
      if (!VARY_TOKEN.test(token)) continue
      const key = token.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      tokens.push(key === 'authorization' ? 'Authorization' : token)
    }
  }
  return tokens.length ? tokens.join(', ') : undefined
}

export async function pipeMedia(req, res, backend, path, download = false) {
  const abort = new AbortController()
  const close = () => abort.abort()
  res.once('close', close)
  try {
    const rawIfNoneMatch = req.headers?.['if-none-match']
    const ifNoneMatch = (Array.isArray(rawIfNoneMatch) ? rawIfNoneMatch.join(', ') : rawIfNoneMatch)?.trim() || undefined
    const response = await backend.media(path, req.method, req.headers?.range, abort.signal, ifNoneMatch)
    const etag = response.headers.get('etag')?.trim() || undefined
    const vary = mergeVary(response.headers.get('vary'), ...(etag || response.status === 304 ? ['Authorization'] : []))
    const headers = {
      'cache-control': etag ? 'private, max-age=0, must-revalidate' : 'private, no-store',
      'x-content-type-options': 'nosniff',
      ...(etag ? { etag } : {}),
      ...(vary ? { vary } : {}),
    }
    const forwarded = response.status === 304
      ? ['content-range', 'accept-ranges']
      : ['content-type', 'content-length', 'content-range', 'accept-ranges']
    for (const name of forwarded) {
      const value = response.headers.get(name)
      if (value !== null) headers[name] = value
    }
    const upstreamType = response.headers.get('content-type')
    if (download && response.ok) {
      headers['content-type'] = 'application/octet-stream'
      const disposition = response.headers.get('content-disposition')
      headers['content-disposition'] = disposition?.startsWith("attachment; filename*=UTF-8''") ? disposition : 'attachment'
    }
    // A node may be older or misconfigured. Serve only media on this origin.
    if (!download && (response.ok || (response.status === 304 && upstreamType !== null))
      && !/^(?:(?:video|audio)\/[a-z0-9.+-]+|image\/(?:avif|bmp|gif|hei[cf]|jpeg|png|webp))$/i.test(upstreamType ?? '')) {
      await response.body?.cancel()
      return res.writeHead(415).end()
    }
    if (response.status === 304) {
      await response.body?.cancel()
      return res.writeHead(304, headers).end()
    }
    if (!response.ok && response.status !== 416) {
      await response.body?.cancel()
      return res.writeHead(response.status).end()
    }
    res.writeHead(response.status, headers)
    if (req.method === 'HEAD' || !response.body) {
      await response.body?.cancel()
      return res.end()
    }
    await pipeline(Readable.fromWeb(response.body), res)
  } catch (error) {
    if (abort.signal.aborted || res.headersSent) return res.destroy()
    throw error
  } finally {
    res.off('close', close)
  }
}

/**
 * Host-owner proxy for the unified node directory (`/api/v1/nodes`). GET
 * lists nodes; GET/POST on a node's sessions subtree is forwarded verbatim,
 * and `sessions/<id>/stream` is piped as server-sent events.
 */
export function registerNodesApi(ctx, backend) {
  const send = (res, status, value) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  }

  return ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') {
        return send(res, 403, { error: 'Host owner required' })
      }
      try {
        const url = new URL(req.url, 'http://localhost')
        const rest = url.pathname.slice(PREFIX.length).replace(/^\/+/, '')
        if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(res, 405, { error: 'GET or POST required' })
        if (!rest) {
          if (req.method !== 'GET') return send(res, 405, { error: 'GET required' })
          // Forward the full directory response, including optional source_errors.
          const directory = await backend.call('/api/v1/nodes')
          const bridge = ctx.get?.('kodeRuntimeBridge')
          return send(res, 200, bridge?.ownsRuntime ? { ...directory, host_boot_id: bridge.bootId } : directory)
        }
        const slash = rest.indexOf('/')
        const node = segment(slash < 0 ? rest : rest.slice(0, slash))
        const tail = slash < 0 ? '' : rest.slice(slash + 1)
        const sessions = tail ? sessionPath(tail, req.method === 'HEAD' ? 'GET' : req.method) : null
        if (!node || !sessions) return send(res, 400, { error: 'Invalid node session path' })
        if (/\/(?:media|fs-download|fs-archive)$/.test(sessions)) {
          const path = url.searchParams.get('path')
          if (!path) return send(res, 400, { error: 'File path is required' })
          return await pipeMedia(req, res, backend, `/api/v1/nodes/${node}/${sessions}?${new URLSearchParams({ path })}`, !sessions.endsWith('/media'))
        }
        if (req.method === 'HEAD') return send(res, 405, { error: 'GET or POST required' })
        const query = new URLSearchParams()
        if (sessions.endsWith('/fs-stat') || sessions.endsWith('/fs-list')) {
          const path = url.searchParams.get('path')
          if (!path) return send(res, 400, { error: 'File path is required' })
          query.set('path', path)
        }
        for (const key of SESSION_QUERY_KEYS) {
          const value = url.searchParams.get(key)
          if (value !== null) {
            if (!/^\d+$/.test(value)) return send(res, 400, { error: `Invalid ${key} cursor` })
            query.set(key, value)
          }
        }
        const suffix = query.toString()
        if (sessions.endsWith('/stream')) return pipeStream(req, res, backend, `/api/v1/nodes/${node}/${sessions}`)
        const path = `/api/v1/nodes/${node}/${sessions}${suffix ? '?' + suffix : ''}`
        const body = req.method === 'POST' ? await readJsonBody(req) : undefined
        return send(res, 200, await backend.call(path, body))
      } catch (error) {
        return send(res, ...nodeErrorResponse(error, 400, '节点请求失败'))
      }
    },
  })
}
