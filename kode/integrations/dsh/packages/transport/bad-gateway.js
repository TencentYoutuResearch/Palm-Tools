import { sanitizeDiagnosticText } from './redact.js'

const MAX_REASON_LENGTH = 240
const DEFAULT_BAD_GATEWAY_REASON = 'HTTP 502 Bad Gateway'

export const BAD_GATEWAY_ERROR_CODE = 'gateway/bad-gateway'
export const MAX_BAD_GATEWAY_BODY_BYTES = 16 * 1024
export const BAD_GATEWAY_BODY_TIMEOUT_MS = 1500
export { sanitizeDiagnosticText }

export function formatTransportHost(host) {
  if (typeof host !== 'string' || !host.trim() || host === 'local') return 'local'
  const normalized = host.trim()
  return normalized.startsWith('ssh:') ? normalized : `ssh:${normalized}`
}

function truncateReason(text, maxLength = MAX_REASON_LENGTH) {
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 1).trimEnd()}…`
}

export function extractBadGatewayReason(rawText, contentType = '') {
  if (typeof rawText !== 'string') return ''
  const trimmed = rawText.trim()
  if (!trimmed) return ''

  let candidate = trimmed
  const lowerType = String(contentType ?? '').toLowerCase()
  const looksJson = lowerType.includes('application/json') || lowerType.includes('+json')
    || (trimmed.startsWith('{') && trimmed.endsWith('}'))

  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.error === 'string' && parsed.error.trim()) candidate = parsed.error
        else if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) candidate = parsed.error.message
        else if (typeof parsed.message === 'string' && parsed.message.trim()) candidate = parsed.message
        else if (Object.keys(parsed).length === 0) candidate = ''
      }
    } catch {
      // Fall back to sanitized raw text when a 502 body is not valid JSON.
    }
  } else if (lowerType.includes('text/html') || /^<!doctype html|^<html[\s>]/i.test(trimmed)) {
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    candidate = titleMatch?.[1]?.trim() || trimmed.replace(/<[^>]+>/g, ' ')
  }

  const sanitized = sanitizeDiagnosticText(candidate)
  if (!sanitized) return ''
  return truncateReason(sanitized, MAX_REASON_LENGTH)
}

function pathnameOf(input) {
  try {
    const target = typeof input === 'string' || input instanceof URL ? input : input?.url
    if (!target) return ''
    return new URL(target, 'http://localhost/').pathname
  } catch {
    return ''
  }
}

function parseRpcRequest(input, init, pathname = pathnameOf(input)) {
  if (String(init?.method ?? '').toUpperCase() !== 'POST') return null
  if (!pathname.startsWith('/api/') || typeof init?.body !== 'string') return null

  let envelope
  try {
    envelope = JSON.parse(init.body)
  } catch {
    return null
  }

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null
  if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || !envelope.rpcId) return null
  if (typeof envelope.method !== 'string' || !envelope.method) return null

  return { rpcId: envelope.rpcId, method: envelope.method, pathname }
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  return null
}

function capUtf8Text(text, maxBytes) {
  if (typeof text !== 'string' || !text) return ''
  const sliced = text.length > maxBytes ? text.slice(0, maxBytes) : text
  const encoded = new TextEncoder().encode(sliced)
  if (encoded.byteLength <= maxBytes) return sliced
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, maxBytes))
  return decoded.endsWith('\uFFFD') ? decoded.slice(0, -1) : decoded
}

async function readResponseText(
  response,
  signal,
  { maxBytes = MAX_BAD_GATEWAY_BODY_BYTES, timeoutMs = BAD_GATEWAY_BODY_TIMEOUT_MS } = {},
) {
  if (signal?.aborted) signal.throwIfAborted()
  let clone
  try {
    clone = response?.clone?.()
  } catch {
    return ''
  }
  if (!clone) return ''

  const hasReader = typeof clone.body?.getReader === 'function'
  if (!hasReader && typeof clone.text !== 'function') return ''

  const TIMEOUT_SENTINEL = Symbol('bad-gateway-body-timeout')
  let reader = null
  let timer = null
  let onAbort = null
  let timedOut = false

  const cancelStream = () => {
    try {
      if (reader) void reader.cancel().catch(() => {})
      else void clone.body?.cancel?.().catch(() => {})
    } catch {
      // Ignore stream cancellation errors when cleaning up 502 diagnostic reads.
    }
  }

  const guards = []
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    guards.push(new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(TIMEOUT_SENTINEL)
        cancelStream()
      }, timeoutMs)
    }))
  }
  if (signal) {
    guards.push(new Promise((_, reject) => {
      onAbort = () => {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        cancelStream()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    }))
  }

  const raceWithGuards = promise => {
    if (!guards.length) return promise
    promise.catch(() => {})
    return Promise.race([...guards, promise])
  }

  try {
    if (hasReader) {
      reader = clone.body.getReader()
      const decoder = new TextDecoder('utf-8', { fatal: false })
      let totalBytes = 0
      let text = ''
      let truncated = false
      while (totalBytes < maxBytes) {
        const { done, value } = await raceWithGuards(reader.read())
        if (signal?.aborted) signal.throwIfAborted()
        if (timedOut) return ''
        if (done) break
        const bytes = toUint8Array(value)
        if (!bytes || bytes.byteLength === 0) continue
        const remaining = maxBytes - totalBytes
        if (bytes.byteLength >= remaining) {
          truncated = bytes.byteLength > remaining
          text += decoder.decode(bytes.subarray(0, remaining), { stream: true })
          totalBytes += remaining
          cancelStream()
          break
        }
        text += decoder.decode(bytes, { stream: true })
        totalBytes += bytes.byteLength
      }
      if (signal?.aborted) signal.throwIfAborted()
      if (timedOut) return ''
      const tail = decoder.decode()
      text += tail
      if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1)
      return text
    }

    const fullText = await raceWithGuards(Promise.resolve().then(() => clone.text()))
    if (signal?.aborted) signal.throwIfAborted()
    if (timedOut) return ''
    return capUtf8Text(fullText, maxBytes)
  } catch (error) {
    cancelStream()
    if (signal?.aborted) throw (signal.reason ?? error)
    return ''
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Preserve target host identity and proxy error detail when an HTTP 502 reaches
 * the browser DSH RPC caller, while keeping non-RPC and non-502 responses untouched.
 */
export async function fetchWithBadGateway(
  input,
  init,
  {
    host = 'local',
    send,
    warn,
    maxBodyBytes = MAX_BAD_GATEWAY_BODY_BYTES,
    bodyTimeoutMs = BAD_GATEWAY_BODY_TIMEOUT_MS,
  } = {},
) {
  const response = await send(input, init, host)
  if (!response || response.status !== 502) return response

  const emitWarn = warn ?? ((...args) => console?.warn?.(...args))
  const hostLabel = formatTransportHost(host)
  const pathname = pathnameOf(input)
  const rpc = parseRpcRequest(input, init, pathname)

  if (!rpc) {
    emitWarn('[kode-transport] HTTP 502', { host: hostLabel, path: pathname || '(unknown)', rpc: false })
    return response
  }

  const rawText = await readResponseText(response, init?.signal, {
    maxBytes: maxBodyBytes,
    timeoutMs: bodyTimeoutMs,
  })
  const contentType = typeof response.headers?.get === 'function' ? response.headers.get('content-type') : ''
  const reason = extractBadGatewayReason(rawText, contentType) || DEFAULT_BAD_GATEWAY_REASON
  const message = `[${hostLabel}] ${reason}`

  emitWarn('[kode-transport] HTTP 502', {
    host: hostLabel,
    path: rpc.pathname,
    method: rpc.method,
    reason,
  })

  return new Response(JSON.stringify({
    type: 'server-response',
    rpcId: rpc.rpcId,
    result: {
      ok: false,
      error: {
        code: BAD_GATEWAY_ERROR_CODE,
        message,
        details: {
          httpStatus: 502,
          host: hostLabel,
        },
      },
    },
  }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })
}
