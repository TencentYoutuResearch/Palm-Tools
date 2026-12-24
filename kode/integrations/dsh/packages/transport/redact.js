const SENSITIVE_WORDS = new Set([
  'token',
  'apikey',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'cookie',
  'cookies',
  'auth',
  'oauth',
  'authorization',
  'credential',
  'credentials',
  'sig',
  'signature',
])

const KEY_MODIFIERS = new Set([
  'api',
  'secret',
  'private',
  'access',
  'auth',
  'oauth',
  'client',
  'signing',
  'session',
  'master',
  'app',
  'ssh',
  'pass',
  'encryption',
  'bearer',
  'proxy',
  'service',
  'user',
])

const FLAT_SENSITIVE_SUFFIX = /(?:token|apikey|secret|password|passwd|passphrase|cookie|credential|credentials|authorization|signature|privatekey|accesskey|clientkey|sessionkey|authkey|appkey|signingkey|masterkey|sshkey)$/

function splitKeyWords(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean)
}

export function isSensitiveDiagnosticKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey || rawKey.length > 64) return false
  const words = splitKeyWords(rawKey)
  if (!words.length) return false
  for (const word of words) {
    if (SENSITIVE_WORDS.has(word)) return true
  }
  if (words.includes('key') || words.includes('keys')) {
    for (const word of words) {
      if (KEY_MODIFIERS.has(word)) return true
    }
  }
  if (words.length === 1 && FLAT_SENSITIVE_SUFFIX.test(words[0])) return true
  return false
}

export function sanitizeDiagnosticText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\b((?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\b((?:proxy-)?authorization[ \t]*:[ \t]*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\b(digest)[ \t]+(?=[A-Za-z0-9_-]{1,32}[ \t]*=)[^\r\n]+/gi, '$1 [REDACTED]')
    .replace(/\b(bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^/?#\s@:]*):([^/?#\s]+)@/g, '$1$2:[REDACTED]@')
    .replace(
      /(^|[\s([{"'<,;=])([A-Za-z0-9._+-]{1,64}):([^\s/?#"';,<>]{1,256})@(?=\[[0-9A-Fa-f:]+\](?::\d{1,5})?(?:[/?#\s)\]}"'.,;<>]|$)|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?(?:[/?#\s)\]}"'.,;<>]|$))/g,
      (match, prefix, user) => (user.toLowerCase() === 'mailto' ? match : `${prefix}${user}:[REDACTED]@`),
    )
    .replace(
      /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{0,63})([ \t]*=[ \t]*)(?:"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^&#\s,;}"'<>]+)/g,
      (match, key, sep) => (isSensitiveDiagnosticKey(key) ? `${key}${sep}[REDACTED]` : match),
    )
    .replace(
      /("([A-Za-z][A-Za-z0-9_-]{0,63})"|(?<![A-Za-z0-9_"-])([A-Za-z][A-Za-z0-9_-]{0,63}))([ \t]*:[ \t]*)(?!\/\/)(?:"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s,;}\]"'<>]+)/g,
      (match, rawKey, quotedKey, bareKey, sep) => (
        isSensitiveDiagnosticKey(quotedKey ?? bareKey) ? `${rawKey}${sep}[REDACTED]` : match
      ),
    )
    .replace(/\s+/g, ' ')
    .trim()
}
