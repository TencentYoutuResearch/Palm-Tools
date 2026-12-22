/**
 * Opt-in safe inline Markdown renderer for in-app toast summaries.
 *
 * Reuses `marked` + `dompurify` (zero new dependencies) to render a strict,
 * single-line inline formatting subset (`strong`, `em`, `code`, `del`, `span`)
 * with zero nested links (`<a>`) and zero raw HTML or media tags.
 */
import { marked, Renderer, type Token, type Tokens } from 'marked'
import DOMPurify from 'dompurify'
import {
  TOAST_DETAIL_MAX_LENGTH,
  TOAST_MARKDOWN_INPUT_MAX_LENGTH,
  boundToastMarkdownInput,
} from './toast.ts'

export { TOAST_DETAIL_MAX_LENGTH, TOAST_MARKDOWN_INPUT_MAX_LENGTH, boundToastMarkdownInput }

const TOAST_ALLOWED_TAGS = ['strong', 'em', 'code', 'del', 'span']
const TOAST_ALLOWED_TAG_SET = new Set(TOAST_ALLOWED_TAGS)
const STRIP_BLOCK_TAGS = new Set(['script', 'style', 'iframe', 'video', 'audio', 'object', 'embed'])
const SAFE_URL_SCHEME = /^(?:https?:|mailto:|\/|#)/i
const UNSAFE_URL_SCHEME = /^(?:javascript|vbscript|data):/i
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]!))
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|quot|apos|nbsp|amp));/g,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16)
        if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
          return String.fromCodePoint(code)
        }
        return match
      }
      switch (named) {
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        case 'nbsp':
          return ' '
        case 'amp':
          return '&'
        default:
          return match
      }
    },
  )
}

function collapseInlineSpaces(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ')
}

function stripDangerousHtmlTokens(tokens: Token[]): Token[] {
  const out: Token[] = []
  let activeBlockedTag: string | null = null

  for (const token of tokens) {
    if (token.type === 'html') {
      const raw = token.raw ?? ''
      if (activeBlockedTag) {
        const closeRe = new RegExp(`</\\s*${activeBlockedTag}\\b`, 'i')
        if (closeRe.test(raw)) activeBlockedTag = null
        continue
      }
      const openMatch = raw.match(/<\s*([a-z][a-z0-9-]*)\b[^>]*>/i)
      if (openMatch) {
        const tagName = openMatch[1].toLowerCase()
        if (STRIP_BLOCK_TAGS.has(tagName)) {
          const closeRe = new RegExp(`</\\s*${tagName}\\b`, 'i')
          if (!/\/>\s*$/.test(raw) && !closeRe.test(raw)) {
            activeBlockedTag = tagName
          }
        }
      }
      // Drop all raw HTML tokens.
      continue
    }

    if (activeBlockedTag) continue

    const cloned: Token = { ...token }
    if ('tokens' in cloned && Array.isArray(cloned.tokens)) {
      cloned.tokens = stripDangerousHtmlTokens(cloned.tokens)
    }
    if (cloned.type === 'list') {
      const listToken = cloned as Tokens.List
      listToken.items = listToken.items.map((item) => ({
        ...item,
        tokens: stripDangerousHtmlTokens(item.tokens),
      }))
    } else if (cloned.type === 'table') {
      const tableToken = cloned as Tokens.Table
      tableToken.header = tableToken.header.map((cell) => ({
        ...cell,
        tokens: stripDangerousHtmlTokens(cell.tokens),
      }))
      tableToken.rows = tableToken.rows.map((row) =>
        row.map((cell) => ({
          ...cell,
          tokens: stripDangerousHtmlTokens(cell.tokens),
        })),
      )
    }
    out.push(cloned)
  }

  return out
}

function createInlineToastRenderer(): Renderer {
  const renderer = new Renderer()

  renderer.space = () => ' '
  renderer.br = () => ' '
  renderer.hr = () => ' '
  renderer.def = () => ''
  renderer.html = () => ''
  renderer.image = () => ''

  renderer.heading = function ({ tokens }) {
    return `${this.parser.parseInline(tokens)} `
  }
  renderer.paragraph = function ({ tokens }) {
    return `${this.parser.parseInline(tokens)} `
  }
  renderer.blockquote = function ({ tokens }) {
    return `${this.parser.parse(tokens)} `
  }
  renderer.list = function ({ items }) {
    const parts = items.map((item) => this.listitem(item).trim()).filter(Boolean)
    return parts.length > 0 ? `${parts.join(' · ')} ` : ''
  }
  renderer.listitem = function (item) {
    const prefix = item.task ? (item.checked ? '☑ ' : '☐ ') : ''
    return `${prefix}${this.parser.parse(item.tokens).trim()}`
  }
  renderer.checkbox = ({ checked }) => (checked ? '☑ ' : '☐ ')

  renderer.table = function (token) {
    const header = token.header
      .map((cell) => this.parser.parseInline(cell.tokens).trim())
      .filter(Boolean)
      .join(' · ')
    const rows = token.rows
      .map((row) =>
        row
          .map((cell) => this.parser.parseInline(cell.tokens).trim())
          .filter(Boolean)
          .join(' · '),
      )
      .filter(Boolean)
    return `${[header, ...rows].filter(Boolean).join(' · ')} `
  }
  renderer.tablerow = ({ text }) => `${text} `
  renderer.tablecell = function (token) {
    return `${this.parser.parseInline(token.tokens)} `
  }

  // Keep code content from fenced/indented blocks while stripping fences and flattening lines.
  renderer.code = ({ text }) => {
    const flattened = collapseInlineSpaces(text).trim()
    return flattened ? `<code>${escapeHtml(flattened)}</code> ` : ''
  }
  renderer.codespan = ({ text }) => {
    const flattened = collapseInlineSpaces(text)
    return `<code>${escapeHtml(flattened)}</code>`
  }

  renderer.strong = function ({ tokens }) {
    return `<strong>${this.parser.parseInline(tokens)}</strong>`
  }
  renderer.em = function ({ tokens }) {
    return `<em>${this.parser.parseInline(tokens)}</em>`
  }
  renderer.del = function ({ tokens }) {
    return `<del>${this.parser.parseInline(tokens)}</del>`
  }

  // Render link text only (never emit <a>) so clickable toast pills never nest interactive elements.
  renderer.link = function ({ href, tokens }) {
    const label = this.parser.parseInline(tokens).trim()
    if (label) return `<span>${label}</span>`
    const trimmedHref = (href ?? '').trim()
    if (!trimmedHref || UNSAFE_URL_SCHEME.test(trimmedHref) || !SAFE_URL_SCHEME.test(trimmedHref)) {
      return ''
    }
    return `<span>${escapeHtml(trimmedHref)}</span>`
  }

  renderer.text = function (token) {
    if ('tokens' in token && token.tokens) {
      return this.parser.parseInline(token.tokens)
    }
    const rawText = collapseInlineSpaces(token.text)
    return 'escaped' in token && token.escaped ? rawText : escapeHtml(rawText)
  }

  return renderer
}

function sanitizeToastHtml(html: string): string {
  const normalized = html.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
  if (DOMPurify.isSupported && typeof DOMPurify.sanitize === 'function') {
    return DOMPurify.sanitize(normalized, {
      ALLOWED_TAGS: TOAST_ALLOWED_TAGS,
      ALLOWED_ATTR: [],
    }).trim()
  }
  // Strict allowlist fallback for non-DOM environments (e.g., Node unit tests).
  return normalized
    .replace(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi, (match, tag: string) => {
      const lower = tag.toLowerCase()
      if (!TOAST_ALLOWED_TAG_SET.has(lower)) return ''
      return match.startsWith('</') ? `</${lower}>` : `<${lower}>`
    })
    .trim()
}

type HtmlPiece =
  | { kind: 'open'; tag: string }
  | { kind: 'close'; tag: string }
  | { kind: 'text'; value: string }

function truncateToastInlineHtml(html: string, limit = TOAST_DETAIL_MAX_LENGTH): string {
  if (!html || limit <= 0) return ''
  const pieces: HtmlPiece[] = []
  const tokenRe = /<(\/?)([a-z0-9]+)\b[^>]*>|([^<]+)/gi
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[2]) {
      const tag = match[2].toLowerCase()
      if (!TOAST_ALLOWED_TAG_SET.has(tag)) continue
      pieces.push({ kind: match[1] === '/' ? 'close' : 'open', tag })
    } else if (match[3]) {
      const decoded = decodeHtmlEntities(match[3])
      if (decoded) pieces.push({ kind: 'text', value: decoded })
    }
  }

  let totalGraphemes = 0
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      for (const _ of graphemeSegmenter.segment(piece.value)) totalGraphemes += 1
    }
  }
  if (totalGraphemes === 0) return ''
  if (totalGraphemes <= limit) return html
  if (limit === 1) return '…'

  const keepBudget = limit - 1
  const kept: Array<{ grapheme: string; tags: string[] }> = []
  const stack: string[] = []

  outer: for (const piece of pieces) {
    if (piece.kind === 'open') {
      stack.push(piece.tag)
    } else if (piece.kind === 'close') {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === piece.tag) {
          stack.splice(i, 1)
          break
        }
      }
    } else {
      for (const { segment } of graphemeSegmenter.segment(piece.value)) {
        kept.push({ grapheme: segment, tags: [...stack] })
        if (kept.length === keepBudget) break outer
      }
    }
  }

  while (kept.length > 0 && /^\s+$/u.test(kept[kept.length - 1].grapheme)) {
    kept.pop()
  }
  const ellipsisTags = kept.length > 0 ? kept[kept.length - 1].tags : []
  if (kept.length === 0 || kept[kept.length - 1].grapheme !== '…') {
    kept.push({ grapheme: '…', tags: ellipsisTags })
  }

  let out = ''
  let active: string[] = []
  for (const item of kept) {
    let common = 0
    while (common < active.length && common < item.tags.length && active[common] === item.tags[common]) {
      common += 1
    }
    for (let i = active.length - 1; i >= common; i--) {
      out += `</${active[i]}>`
    }
    for (let i = common; i < item.tags.length; i++) {
      out += `<${item.tags[i]}>`
    }
    active = item.tags
    out += escapeHtml(item.grapheme)
  }
  for (let i = active.length - 1; i >= 0; i--) {
    out += `</${active[i]}>`
  }
  return out
}

/**
 * Render an opt-in safe inline Markdown subset for a toast summary.
 * Bounds input to `<= 1024` graphemes, renders DOMPurify-sanitized HTML limited to
 * `strong / em / code / del / span` with no attributes, and truncates visible text to `<= 220` graphemes.
 */
export function renderToastInlineMarkdown(source: string): string {
  const bounded = boundToastMarkdownInput(source, TOAST_MARKDOWN_INPUT_MAX_LENGTH).trim()
  if (!bounded) return ''
  const tokens = stripDangerousHtmlTokens(marked.lexer(bounded, { gfm: true }))
  const renderer = createInlineToastRenderer()
  const rendered = marked.parser(tokens, { renderer, gfm: true })
  return truncateToastInlineHtml(sanitizeToastHtml(rendered), TOAST_DETAIL_MAX_LENGTH)
}

/**
 * Convert an opt-in Markdown toast summary into clean plain text (for tooltips/accessibility)
 * truncated to `<= 220` graphemes without exposing raw Markdown delimiters like `**`, `` ` ``, or `~~`.
 */
export function toastMarkdownToPlainText(source: string): string {
  const safeHtml = renderToastInlineMarkdown(source)
  if (!safeHtml) return ''
  return decodeHtmlEntities(safeHtml.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim()
}
