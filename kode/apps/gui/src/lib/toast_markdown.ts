/**
 * Opt-in safe inline Markdown renderer for in-app toast summaries.
 *
 * Reuses `marked` + `dompurify` (zero new dependencies) to render a strict,
 * single-line inline formatting subset (`strong`, `em`, `code`, `del`, `span`)
 * with zero nested links (`<a>`) and zero raw HTML or media tags.
 */
import { marked, Renderer, type Token, type Tokens } from 'marked'
import DOMPurify from 'dompurify'

const TOAST_ALLOWED_TAGS = ['strong', 'em', 'code', 'del', 'span']
const TOAST_ALLOWED_TAG_SET = new Set(TOAST_ALLOWED_TAGS)
const STRIP_BLOCK_TAGS = new Set(['script', 'style', 'iframe', 'video', 'audio', 'object', 'embed'])
const SAFE_URL_SCHEME = /^(?:https?:|mailto:|\/|#)/i
const UNSAFE_URL_SCHEME = /^(?:javascript|vbscript|data):/i

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]!))
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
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

/**
 * Render an opt-in safe inline Markdown subset for a toast summary.
 * Returns DOMPurify-sanitized HTML limited to `strong / em / code / del / span` with no attributes.
 */
export function renderToastInlineMarkdown(source: string): string {
  const trimmed = source.trim()
  if (!trimmed) return ''
  const tokens = stripDangerousHtmlTokens(marked.lexer(trimmed, { gfm: true }))
  const renderer = createInlineToastRenderer()
  const rendered = marked.parser(tokens, { renderer, gfm: true })
  return sanitizeToastHtml(rendered)
}

/**
 * Convert an opt-in Markdown toast summary into clean plain text (for tooltips/accessibility)
 * without exposing raw Markdown delimiters like `**`, `` ` ``, or `~~`.
 */
export function toastMarkdownToPlainText(source: string): string {
  const safeHtml = renderToastInlineMarkdown(source)
  if (!safeHtml) return ''
  return decodeBasicEntities(safeHtml.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim()
}
