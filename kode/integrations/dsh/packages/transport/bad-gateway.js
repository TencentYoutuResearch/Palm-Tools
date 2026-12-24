const MAX_REASON_LENGTH = 240
const DEFAULT_BAD_GATEWAY_REASON = 'HTTP 502 Bad Gateway'

export const BAD_GATEWAY_ERROR_CODE = 'gateway/bad-gateway'

export function formatTransportHost(host) {
  if (typeof host !== 'string' || !host.trim() || host === 'local') return 'local'
  const normalized = host.trim()
  return normalized.startsWith('ssh:') ? normalized : `ssh:${normalized}`
}

export function sanitizeDiagnosticText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\b((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]')
    .replace(/\b(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"'&<>]+)/gi, '$1[REDACTED]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1$2:[REDACTED]@')
    .replace(
      /\b((?:[a-z0-9_-]*[_-])?(?:token|api[_-]?key|secret|password|passwd|cookie|auth|credential|sig|signature)\s*=\s*)(?:"[^"]*"|'[^']*'|[^&#\s,;}"'<>]+)/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:"(?:[a-z0-9_-]*[_-])?(?:token|api[_-]?key|secret|password|passwd|cookie|credential)"|\b(?:[a-z0-9_-]*[_-])?(?:token|api[_-]?key|secret|password|passwd|cookie|credential))\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"'<>]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim()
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

async function readResponseText(response, signal) {
  if (signal?.aborted) signal.throwIfAborted()
  let clone
  try {
    clone = response?.clone?.()
  } catch {
    return ''
  }
  if (!clone || typeof clone.text !== 'function') return ''

  let onAbort
  try {
    const read = Promise.resolve().then(() => clone.text())
    if (!signal) return await read
    read.catch(() => {})
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        void clone.body?.cancel?.().catch(() => {})
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    return await Promise.race([read, aborted])
  } catch (error) {
    if (signal?.aborted) throw error
    return ''
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Preserve target host identity and proxy error detail when an HTTP 502 reaches
 * the browser DSH RPC caller, while keeping non-RPC and non-502 responses untouched.
 */
export async function fetchWithBadGateway(input, init, { host = 'local', send, warn } = {}) {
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

  const rawText = await readResponseText(response, init?.signal)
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
