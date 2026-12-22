import { get, writable } from 'svelte/store'

export type ToastSeverity = 'info' | 'success' | 'warning' | 'error'
export type ToastStatus = 'running' | 'done' | 'awaiting' | 'failed' | 'system'
export type ToastSourceKind = 'partner' | 'subagent' | 'extension' | 'system'
export type ToastTextFormat = 'plain' | 'markdown'

export interface ToastAvatar {
  avatarId?: string | null
  imageUrl?: string | null
  backendKey?: string | null
}

export interface ToastInput {
  severity: ToastSeverity
  title: string
  detail?: string
  durationMs?: number
  format?: ToastTextFormat
  status?: ToastStatus
  avatar?: ToastAvatar
  sourceKind?: ToastSourceKind
  sourceLabel?: string
  botId?: string | null
  parentSessionId?: string | number | null
  parentSessionTitle?: string | null
  childSessionId?: string | number | null
  childSessionTitle?: string | null
  notificationId?: string | null
  notificationGroup?: string | null
  pauseOnHover?: boolean
  onClick?: () => void
}

export interface Toast extends ToastInput {
  id: number
  format: ToastTextFormat
  status: ToastStatus
  sourceKind: ToastSourceKind
  durationMs: number
  pauseOnHover: boolean
  createdAt: number
  expiresAt: number
  remainingMs: number
  paused: boolean
  pausedAt: number | null
}

export const MAX_TOASTS = 3
export const TOAST_TITLE_MAX_LENGTH = 80
export const TOAST_DETAIL_MAX_LENGTH = 220
export const TOAST_MARKDOWN_INPUT_MAX_LENGTH = 1024

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function countToastGraphemes(text: string): number {
  if (!text) return 0
  let count = 0
  for (const _ of graphemeSegmenter.segment(text)) count += 1
  return count
}

/**
 * Safely truncate `text` to at most `limit` extended grapheme clusters (including `…`
 * when truncated), never splitting UTF-16 surrogate pairs or emoji ZWJ sequences.
 */
export function clipToastText(text: string, limit: number): string {
  if (limit <= 0 || !text) return ''
  let count = 0
  let lastNonWsEnd = 0
  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    if (count === limit) {
      return text.slice(0, lastNonWsEnd) + '…'
    }
    count += 1
    if (count < limit && !/^\s+$/u.test(segment)) {
      lastNonWsEnd = index + segment.length
    }
  }
  return text
}

function sliceGraphemePrefix(text: string, maxGraphemes: number): string {
  if (maxGraphemes <= 0 || !text) return ''
  let count = 0
  for (const { index } of graphemeSegmenter.segment(text)) {
    if (count === maxGraphemes) return text.slice(0, index)
    count += 1
  }
  return text
}

export function formatToastSingleLine(text: string, limit: number): string {
  if (!text || limit <= 0) return ''
  const collapsed = text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
  if (!collapsed) return ''
  return clipToastText(collapsed, limit)
}

function findExactBacktickRun(text: string, from: number, runLen: number): number {
  let i = from
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1
      continue
    }
    let k = 0
    while (i + k < text.length && text[i + k] === '`') k += 1
    if (k === runLen) return i
    i += k
  }
  return -1
}

type LinkScanResult =
  | { status: 'complete'; endIdx: number }
  | { status: 'unclosed-dest'; closeBracketIdx: number }
  | { status: 'unclosed-label' }
  | { status: 'not-a-link' }

function inspectLinkAt(text: string, openBracketIdx: number): LinkScanResult {
  let depth = 1
  let j = openBracketIdx + 1
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\\' && j + 1 < text.length) {
      j += 2
      continue
    }
    if (ch === '`') {
      let k = 0
      while (j + k < text.length && text[j + k] === '`') k += 1
      const closeCode = findExactBacktickRun(text, j + k, k)
      if (closeCode === -1) return { status: 'unclosed-label' }
      j = closeCode + k
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) break
    }
    j += 1
  }
  if (depth !== 0 || j >= text.length) return { status: 'unclosed-label' }

  const closeBracketIdx = j
  const next = text[closeBracketIdx + 1]
  if (next === '(') {
    let parenDepth = 1
    let inAngle = false
    let p = closeBracketIdx + 2
    while (p < text.length) {
      const c = text[p]
      if (c === '\\' && p + 1 < text.length) {
        p += 2
        continue
      }
      if (inAngle) {
        if (c === '>') inAngle = false
      } else if (c === '<' && p === closeBracketIdx + 2) {
        inAngle = true
      } else if (c === '(') {
        parenDepth += 1
      } else if (c === ')') {
        parenDepth -= 1
        if (parenDepth === 0) return { status: 'complete', endIdx: p + 1 }
      }
      p += 1
    }
    return { status: 'unclosed-dest', closeBracketIdx }
  }
  if (next === '[') {
    let p = closeBracketIdx + 2
    while (p < text.length) {
      const c = text[p]
      if (c === '\\' && p + 1 < text.length) {
        p += 2
        continue
      }
      if (c === ']') return { status: 'complete', endIdx: p + 1 }
      p += 1
    }
    return { status: 'unclosed-dest', closeBracketIdx }
  }
  return { status: 'not-a-link' }
}

function applyEmphasisDelimiterRun(
  stack: string[],
  ch: '*' | '_' | '~',
  runLen: number,
  canOpen: boolean,
  canClose: boolean,
): number {
  let rem = ch === '~' ? 2 : Math.min(runLen, 3)
  let closed = 0
  if (canClose) {
    while (rem > 0) {
      let matchIdx = -1
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s][0] === ch && (ch !== '~' || stack[s].length === 2)) {
          if (stack[s].length <= rem || rem < stack[s].length) {
            matchIdx = s
            break
          }
        }
      }
      if (matchIdx === -1) break
      const entry = stack[matchIdx]
      // Closing an outer opener implicitly drops unclosed inner openers above it.
      stack.length = matchIdx + 1
      if (entry.length <= rem) {
        stack.pop()
        rem -= entry.length
        closed += entry.length
      } else {
        stack[matchIdx] = ch.repeat(entry.length - rem)
        closed += rem
        rem = 0
      }
    }
  }
  if (canOpen && rem > 0) {
    if (ch === '~') {
      if (rem >= 2) stack.push('~~')
    } else {
      if (rem === 3) stack.push(ch.repeat(2), ch)
      else stack.push(ch.repeat(rem))
    }
  }
  return closed
}

function finalizeRepairedMarkdown(
  rawBody: string,
  emphStack: string[],
  appendEllipsis: boolean,
  limit: number,
): string {
  const body = rawBody.trimEnd()
  if (!body) return ''
  const closers = [...emphStack].reverse().join('')
  const ellipsis = appendEllipsis && !body.endsWith('…') ? '…' : ''
  const overhead = (ellipsis ? 1 : 0) + closers.length
  const maxBody = Math.max(0, limit - overhead)
  const safeBody = countToastGraphemes(body) > maxBody
    ? sliceGraphemePrefix(body, maxBody).trimEnd()
    : body
  if (!safeBody) return ''
  return `${safeBody}${ellipsis}${closers}`
}

/**
 * Bound untrusted/long Markdown input to at most `limit` graphemes (`1024` by default)
 * before passing it to `marked`, while repairing inline/block constructs severed at the
 * cut point so truncated output never leaks raw `**`, `` ` ``, `[...]`, or broken tags.
 */
export function boundToastMarkdownInput(
  source: string,
  limit = TOAST_MARKDOWN_INPUT_MAX_LENGTH,
): string {
  if (!source || limit <= 0) return ''
  const trimmed = source.trim()
  if (!trimmed) return ''

  const segments: string[] = []
  let exceeded = false
  for (const { segment } of graphemeSegmenter.segment(trimmed)) {
    if (segments.length === limit) {
      exceeded = true
      break
    }
    segments.push(segment)
  }
  if (!exceeded) return source
  if (limit <= 16) return clipToastText(trimmed, limit)

  const headroom = 16
  let work = segments.slice(0, limit - headroom).join('')

  // 1) Strip unclosed HTML comments or dangerous blocked HTML containers cut mid-block.
  const lastCommentOpen = work.lastIndexOf('<!--')
  if (lastCommentOpen !== -1 && work.indexOf('-->', lastCommentOpen + 4) === -1) {
    work = work.slice(0, lastCommentOpen)
  }
  for (const tag of ['script', 'style', 'iframe', 'video', 'audio', 'object', 'embed']) {
    const openRe = new RegExp(`<\\s*${tag}\\b[^>]*>`, 'gi')
    const closeRe = new RegExp(`</\\s*${tag}\\b[^>]*>`, 'gi')
    let lastOpen: RegExpExecArray | null = null
    let m: RegExpExecArray | null
    while ((m = openRe.exec(work)) !== null) {
      if (!/\/>\s*$/.test(m[0])) lastOpen = m
    }
    if (lastOpen) {
      closeRe.lastIndex = lastOpen.index + lastOpen[0].length
      if (!closeRe.exec(work)) {
        work = work.slice(0, lastOpen.index)
      }
    }
  }
  const trailingAngle = work.match(/<([^>\r\n]*)$/)
  if (trailingAngle && trailingAngle.index !== undefined) {
    const inner = trailingAngle[1]
    if (/^(?:https?:\/\/|mailto:)\S+$/i.test(inner)) {
      return sliceGraphemePrefix(`${work.slice(0, trailingAngle.index)}<${inner}>…`, limit)
    }
    if (/^\s*(?:\/?[a-zA-Z]|!)/.test(inner)) {
      work = work.slice(0, trailingAngle.index)
    }
  }

  // 2) Close or drop an open fenced code block severed by the input bound.
  const lines = work.split(/\r?\n/)
  let openFence: { char: '`' | '~'; len: number; lineIndex: number } | null = null
  for (let li = 0; li < lines.length; li++) {
    const stripped = lines[li].replace(/^[ \t]{0,3}(?:>[ \t]*)*/, '')
    const fenceMatch = stripped.match(/^(`{3,}|~{3,})(.*)$/)
    if (!fenceMatch) continue
    const marker = fenceMatch[1]
    const ch = marker[0] as '`' | '~'
    const rest = fenceMatch[2]
    if (!openFence) {
      if (ch === '`' && rest.includes('`')) continue
      openFence = { char: ch, len: marker.length, lineIndex: li }
    } else if (openFence.char === ch && marker.length >= openFence.len && rest.trim() === '') {
      openFence = null
    }
  }
  if (openFence) {
    if (openFence.lineIndex === lines.length - 1) {
      work = lines.slice(0, -1).join('\n').trimEnd()
      if (!work) return ''
    } else {
      if (openFence.len > 3) {
        lines[openFence.lineIndex] = lines[openFence.lineIndex].replace(
          openFence.char.repeat(openFence.len),
          openFence.char.repeat(3),
        )
        work = lines.join('\n')
      }
      const closer = openFence.char.repeat(Math.min(openFence.len, 3))
      return sliceGraphemePrefix(`${work.trimEnd()}…\n${closer}`, limit)
    }
  }

  // 3) Repair inline constructs in the trailing paragraph (inline tokens do not cross blank lines).
  let paraStart = 0
  const blankLineRe = /\r?\n[ \t]*\r?\n/g
  let blankMatch: RegExpExecArray | null
  while ((blankMatch = blankLineRe.exec(work)) !== null) {
    paraStart = blankMatch.index + blankMatch[0].length
  }
  const head = work.slice(0, paraStart)
  const para = work.slice(paraStart)
  const emphStack: string[] = []
  let out = ''
  let i = 0
  let atLineStart = true

  while (i < para.length) {
    if (atLineStart) {
      const prefixMatch = para.slice(i).match(/^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+|#{1,6}[ \t]+)?/)
      if (prefixMatch && prefixMatch[0].length > 0) {
        out += prefixMatch[0]
        i += prefixMatch[0].length
      }
      atLineStart = false
      if (i >= para.length) break
    }

    const ch = para[i]
    if (ch === '\n') {
      out += '\n'
      i += 1
      atLineStart = true
      continue
    }
    if (ch === '\r') {
      out += '\r'
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < para.length) {
      out += para.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '`') {
      let k = 0
      while (i + k < para.length && para[i + k] === '`') k += 1
      const closeIdx = findExactBacktickRun(para, i + k, k)
      if (closeIdx !== -1) {
        out += para.slice(i, closeIdx + k)
        i = closeIdx + k
        continue
      }
      const codeBody = para.slice(i + k).trimEnd()
      if (codeBody) {
        const tick = '`'.repeat(Math.min(k, 3))
        out += `${tick}${codeBody}…${tick}`
        return finalizeRepairedMarkdown(head + out, emphStack, false, limit)
      }
      break
    }
    if (ch === '!' && para[i + 1] === '[') {
      const imgScan = inspectLinkAt(para, i + 1)
      if (imgScan.status === 'complete') {
        out += para.slice(i, imgScan.endIdx)
        i = imgScan.endIdx
        continue
      }
      // Drop severed trailing image syntax (images render empty in toasts).
      break
    }
    if (ch === '[') {
      const linkScan = inspectLinkAt(para, i)
      if (linkScan.status === 'complete') {
        out += para.slice(i, linkScan.endIdx)
        i = linkScan.endIdx
        continue
      }
      if (linkScan.status === 'unclosed-dest') {
        const rawLabel = para.slice(i + 1, linkScan.closeBracketIdx)
        if (rawLabel.trim()) {
          out += `[${rawLabel}](#)`
        }
        return finalizeRepairedMarkdown(head + out, emphStack, true, limit)
      }
      if (linkScan.status === 'unclosed-label') {
        i += 1
        continue
      }
      out += '['
      i += 1
      continue
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      let runLen = 0
      while (i + runLen < para.length && para[i + runLen] === ch) runLen += 1
      if (ch === '~' && runLen !== 2) {
        if (i + runLen < para.length) out += para.slice(i, i + runLen)
        i += runLen
        continue
      }
      const prevChar = i > 0 ? para[i - 1] : '\n'
      const nextChar = i + runLen < para.length ? para[i + runLen] : '\n'
      const prevIsWs = /\s/.test(prevChar)
      const nextIsWs = /\s/.test(nextChar)
      const prevIsWord = /[0-9A-Za-z_]/.test(prevChar)
      const nextIsWord = /[0-9A-Za-z_]/.test(nextChar)
      if (ch === '_' && prevIsWord && nextIsWord) {
        out += para.slice(i, i + runLen)
        i += runLen
        continue
      }
      const canClose = !prevIsWs && (ch !== '_' || !nextIsWord || /[\p{P}\p{S}]/u.test(nextChar))
      const canOpen = !nextIsWs && (ch !== '_' || !prevIsWord || /[\p{P}\p{S}]/u.test(prevChar))
      const closed = applyEmphasisDelimiterRun(emphStack, ch, runLen, canOpen, canClose)
      if (i + runLen === para.length) {
        if (closed > 0) out += ch.repeat(closed)
      } else {
        out += para.slice(i, i + runLen)
      }
      i += runLen
      continue
    }

    out += ch
    i += 1
  }

  return finalizeRepairedMarkdown(head + out, emphStack, true, limit)
}

export const DEFAULT_DURATION_BY_STATUS: Record<ToastStatus, number> = {
  system: 3200,
  running: 3200,
  done: 5500,
  failed: 8000,
  awaiting: 10000,
}

export const toasts = writable<Toast[]>([])

let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()

export function hasToastAvatar(avatar?: ToastAvatar | null): boolean {
  if (!avatar) return false
  return Boolean(avatar.avatarId?.trim() || avatar.imageUrl?.trim() || avatar.backendKey?.trim())
}

export function resolveToastSourceKind(
  input: Pick<ToastInput, 'sourceKind' | 'botId' | 'parentSessionId' | 'childSessionId'>,
): ToastSourceKind {
  if (input.sourceKind) return input.sourceKind
  if (input.childSessionId != null) return 'subagent'
  if (input.botId || input.parentSessionId != null) return 'partner'
  return 'system'
}

export function resolveToastStatus(
  input: Pick<ToastInput, 'severity' | 'status' | 'sourceKind' | 'avatar' | 'botId' | 'parentSessionId'>,
): ToastStatus {
  if (input.status) return input.status
  switch (input.severity) {
    case 'success':
      return 'done'
    case 'warning':
      return 'awaiting'
    case 'error':
      return 'failed'
    case 'info':
    default: {
      const hasSessionContext = Boolean(
        input.sourceKind === 'partner' ||
        input.sourceKind === 'subagent' ||
        input.botId ||
        input.parentSessionId != null ||
        hasToastAvatar(input.avatar),
      )
      return hasSessionContext ? 'running' : 'system'
    }
  }
}

export function defaultDurationForStatus(status: ToastStatus): number {
  return DEFAULT_DURATION_BY_STATUS[status]
}

export function isToastClickable(
  toast: Pick<Toast, 'onClick' | 'parentSessionId' | 'botId'>,
): boolean {
  return Boolean(toast.onClick || toast.parentSessionId != null || toast.botId)
}

export function toastRemainingMs(toast: Pick<Toast, 'paused' | 'remainingMs' | 'expiresAt'>, now = Date.now()): number {
  if (toast.paused) return Math.max(0, toast.remainingMs)
  return Math.max(0, toast.expiresAt - now)
}

export function toastProgressPercent(
  toast: Pick<Toast, 'durationMs' | 'paused' | 'remainingMs' | 'expiresAt'>,
  now = Date.now(),
): number {
  if (toast.durationMs <= 0) return 0
  const remaining = toastRemainingMs(toast, now)
  return Math.max(0, Math.min(100, (remaining / toast.durationMs) * 100))
}

export const SAFE_TOAST_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i
const SAFE_BUNDLED_ASSET_PATH_RE =
  /^\/(?:backend-icons|agent-avatars)\/(?!.*\.\.)[^\s\\]+$/i
const ABSOLUTE_DISK_PATH_RE = /^(?:\/(?!\/)|[a-zA-Z]:[\\/]|\\\\|file:\/\/)/i
const IMAGE_URL_PATTERN = /^(?:https?:\/\/|asset:\/\/|tauri:\/\/|blob:|\.\/)/i
const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i
const ICON_PREFIX_PATTERN = /^(?:agent|icon|preset):(.+)$/i

/**
 * Only allow self-contained base64 raster data URLs (`png`/`jpeg`/`webp`/`gif`).
 * Explicitly rejects `data:image/svg+xml` and non-image schemes to prevent XSS.
 */
export function isSafeToastAvatarDataUrl(value?: string | null): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.length > 0 && SAFE_TOAST_IMAGE_DATA_URL_RE.test(trimmed)
}

/**
 * Detect local filesystem absolute paths (POSIX `/Users/...`, Windows `C:\...`,
 * UNC `\\...`, `file://...`) that cannot be loaded from `kode-app://gui/` or DSH.
 * Bundled GUI static assets under `/backend-icons/` and `/agent-avatars/` are excluded.
 */
export function isAbsoluteDiskPath(value?: string | null): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (SAFE_BUNDLED_ASSET_PATH_RE.test(trimmed)) return false
  return ABSOLUTE_DISK_PATH_RE.test(trimmed)
}

function normalizeBackendKey(value?: string | null): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return trimmed.replace(/^builtin-/i, '') || null
}

/**
 * Convert a notification's raw `avatar` + `bot_agent_type` strings into a
 * structured `ToastAvatar` supporting the 4-level fallback chain.
 */
export function toastAvatarFromSpec(
  avatar?: string | null,
  agentType?: string | null,
): ToastAvatar | undefined {
  const backendKey = normalizeBackendKey(agentType)
  const raw = avatar?.trim() ?? ''
  if (raw) {
    const iconMatch = raw.match(ICON_PREFIX_PATTERN)
    if (iconMatch) {
      const resolvedKey = normalizeBackendKey(iconMatch[1]) ?? backendKey
      return resolvedKey ? { backendKey: resolvedKey } : undefined
    }
    if (/^data:/i.test(raw)) {
      if (isSafeToastAvatarDataUrl(raw)) {
        return { imageUrl: raw, backendKey }
      }
      return backendKey ? { backendKey } : undefined
    }
    if (SAFE_BUNDLED_ASSET_PATH_RE.test(raw)) {
      return { imageUrl: raw, backendKey }
    }
    if (isAbsoluteDiskPath(raw)) {
      return backendKey ? { backendKey } : undefined
    }
    if (/\.svg(?:[?#].*)?$/i.test(raw)) {
      return backendKey ? { backendKey } : undefined
    }
    if (IMAGE_URL_PATTERN.test(raw) || IMAGE_EXT_PATTERN.test(raw)) {
      return { imageUrl: raw, backendKey }
    }
    return { avatarId: raw, backendKey }
  }
  return backendKey ? { backendKey } : undefined
}

function clearTimer(id: number) {
  const existing = timers.get(id)
  if (existing) {
    clearTimeout(existing)
    timers.delete(id)
  }
}

function scheduleRemoval(id: number, delayMs: number) {
  // 现有同 id 定时器先清掉,避免重复触发
  clearTimer(id)
  const timer = setTimeout(() => {
    timers.delete(id)
    removeToast(id)
  }, Math.max(0, delayMs))
  timers.set(id, timer)
}

export function pushToast(input: ToastInput): number {
  const now = Date.now()
  const format = input.format ?? 'plain'
  const sourceKind = resolveToastSourceKind(input)
  const status = resolveToastStatus({ ...input, sourceKind })
  const duration = input.durationMs ?? defaultDurationForStatus(status)
  const pauseOnHover = input.pauseOnHover ?? true
  const title = formatToastSingleLine(input.title, TOAST_TITLE_MAX_LENGTH)
  const detail = input.detail === undefined
    ? undefined
    : (format === 'markdown'
      ? boundToastMarkdownInput(input.detail, TOAST_MARKDOWN_INPUT_MAX_LENGTH)
      : clipToastText(input.detail, TOAST_DETAIL_MAX_LENGTH))
  const sourceLabel = input.sourceLabel !== undefined
    ? (formatToastSingleLine(input.sourceLabel, TOAST_TITLE_MAX_LENGTH) || undefined)
    : undefined
  const parentSessionTitle = typeof input.parentSessionTitle === 'string'
    ? formatToastSingleLine(input.parentSessionTitle, TOAST_TITLE_MAX_LENGTH)
    : input.parentSessionTitle
  const childSessionTitle = typeof input.childSessionTitle === 'string'
    ? formatToastSingleLine(input.childSessionTitle, TOAST_TITLE_MAX_LENGTH)
    : input.childSessionTitle
  const toast: Toast = {
    ...input,
    title,
    detail,
    sourceLabel,
    parentSessionTitle,
    childSessionTitle,
    id: nextId++,
    format,
    status,
    sourceKind,
    durationMs: duration,
    pauseOnHover,
    createdAt: now,
    expiresAt: now + duration,
    remainingMs: duration,
    paused: false,
    pausedAt: null,
  }
  toasts.update((list) => {
    const next = [toast, ...list]
    while (next.length > MAX_TOASTS) {
      // 淘汰最老的:即 createdAt 最小的、列表末尾的
      const evicted = next.pop()
      if (evicted) clearTimer(evicted.id)
    }
    return next
  })
  scheduleRemoval(toast.id, duration)
  return toast.id
}

export function pauseToast(id: number, now = Date.now()): boolean {
  const current = get(toasts).find((t) => t.id === id)
  if (!current || !current.pauseOnHover || current.paused) return false
  clearTimer(id)
  const remainingMs = Math.max(0, current.expiresAt - now)
  toasts.update((list) =>
    list.map((t) =>
      t.id === id
        ? { ...t, paused: true, pausedAt: now, remainingMs }
        : t,
    ),
  )
  return true
}

export function resumeToast(id: number, now = Date.now()): boolean {
  const current = get(toasts).find((t) => t.id === id)
  if (!current || !current.paused) return false
  const remainingMs = Math.max(0, current.remainingMs)
  if (remainingMs <= 0) {
    removeToast(id)
    return true
  }
  const expiresAt = now + remainingMs
  toasts.update((list) =>
    list.map((t) =>
      t.id === id
        ? { ...t, paused: false, pausedAt: null, expiresAt, remainingMs }
        : t,
    ),
  )
  scheduleRemoval(id, remainingMs)
  return true
}

export function removeToast(id: number) {
  toasts.update((list) => list.filter((t) => t.id !== id))
  clearTimer(id)
}

export function dismissToastsByNotification(target: { id?: string | null; group?: string | null }): number {
  const id = typeof target.id === 'string' && target.id.trim() ? target.id.trim() : null
  const group = typeof target.group === 'string' && target.group.trim() ? target.group.trim() : null
  if (!id && !group) return 0
  let removed: number[] = []
  toasts.update((list) => {
    const keep: Toast[] = []
    for (const item of list) {
      const hit = id ? item.notificationId === id : item.notificationGroup === group
      if (hit) removed.push(item.id)
      else keep.push(item)
    }
    return keep
  })
  for (const tid of removed) clearTimer(tid)
  return removed.length
}

export function clearToasts() {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  toasts.set([])
}
