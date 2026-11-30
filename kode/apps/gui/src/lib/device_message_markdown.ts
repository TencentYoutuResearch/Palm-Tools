/**
 * Chat-oriented Markdown renderer for the desktop Monitor.
 *
 * The GUI already ships `marked` + `highlight.js` + `DOMPurify` for workspace
 * previews; this reuses the same pipeline with chat-safe defaults (no raw
 * HTML, no embedded media, no workspace-only Mermaid rendering).
 */

import { marked, Renderer } from 'marked'
import hljs from 'highlight.js'
import DOMPurify from 'dompurify'
import { normalizeMessageMarkdown } from './device_transcript'

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]!))
}

export function renderMessageMarkdown(source: string): string {
  const renderer = new Renderer()
  renderer.html = ({ text }) => escapeHtml(text)
  renderer.code = ({ text, lang }) => {
    const language = lang?.split(/\s+/)[0]?.toLowerCase()
    let body = escapeHtml(text)
    let className = 'hljs'
    try {
      if (language && hljs.getLanguage(language)) {
        body = hljs.highlight(text, { language }).value
        className = `hljs language-${language}`
      }
    } catch {
      // Escaped source is the fallback.
    }
    return `<pre><code class="${className}">${body}</code></pre>`
  }
  renderer.link = ({ href, title, text }) => {
    const label = text || escapeHtml(href)
    const safeTitle = title ? ` title="${escapeHtml(title)}"` : ''
    return `<a href="${escapeHtml(href)}"${safeTitle} target="_blank" rel="noreferrer noopener">${label}</a>`
  }
  const html = marked.parse(normalizeMessageMarkdown(source), {
    renderer,
    async: false,
    gfm: true,
    breaks: true,
  })
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'iframe', 'form', 'input', 'button', 'img', 'video', 'audio'],
    FORBID_ATTR: ['style', 'srcset'],
  })
}
