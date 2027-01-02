  // PA owns a textarea rather than the Chat editor. Reuse its action, excerpt
  // and plain Markdown wire format without putting preview metadata in prompts.
  function paQuotedPrompt(body, quote) {
    if (!quote) return body
    const prefix = quote.text.trim().split(/\r?\n/u).map(line => '> ' + line).join('\n')
    return body ? prefix + '\n\n' + body : prefix
  }

  function splitPaQuote(text) {
    const lines = text.split(/\r?\n/u)
    let end = 0
    while (lines[end] === '>' || lines[end]?.startsWith('> ')) end++
    if (!end || lines[end]?.trim()) return { body: text }
    return { excerpt: lines.slice(0, end).map(line => line.slice(2)).join('\n'), body: lines.slice(end).join('\n').trimStart() }
  }

  function paSelectedExcerpt(body, selection) {
    if (!body || !selection || selection.isCollapsed ||
        !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) return ''
    return selection.toString().trim()
  }

  function usePaQuote(scope, textarea) {
    const [pending, setPending] = useState(null)
    const quote = pending?.scope === scope ? pending : null
    useEffect(() => { setPending(value => value?.scope === scope ? value : null) }, [scope])
    return {
      quote,
      insert(text, author, itemRef) {
        setPending({ text, author, scope, itemRef })
        textarea.current?.focus()
      },
      clear() { setPending(null) },
      restore() { setPending(value => value ?? quote) },
    }
  }

  function PaQuoteAction({ text, author, insert }) {
    const container = useRef(null)
    const insertQuote = () => {
      const turn = container.current.closest('.kode-pa-turn-user,.kode-pa-turn-assistant')
      const body = turn?.querySelector('.kode-pa-user-bubble,.kode-pa-assistant-body')
      const selection = window.getSelection()
      const excerpt = paSelectedExcerpt(body, selection)
      if (excerpt) selection.removeAllRanges()
      insert(excerpt || text, author)
    }
    return h('span', { ref: container, className: 'kode-pa-quote-action', onMouseDown: event => event.preventDefault() },
      h(QuoteReplyAction, { text, inputActions: { insertQuote } }))
  }

  function PaQuotePreview({ quote, clear }) {
    if (!quote) return null
    return h('div', { className: 'kode-pa-quote kode-pa-quote-draft' },
      h(QuotePreview, { text: quote.text, summary: { ...quoteReplySummary(quote.text), label: quote.author, title: quote.author } }),
      typeof KodeIconButton === 'function'
        ? h(KodeIconButton, { icon: IconCloseOutlineRegular, label: kodeT('关闭'), size: 'xs', className: 'kode-pa-icon-act', onClick: clear })
        : h('button', { type: 'button', className: 'kode-pa-icon-act', 'aria-label': kodeT('关闭'), onClick: clear },
          h(IconCloseOutlineRegular, { size: 16 })))
  }

  function PaQuotedBody({ text }) {
    const { excerpt, body } = splitPaQuote(text)
    return excerpt ? h(React.Fragment, null,
      h('blockquote', { className: 'kode-pa-quote' }, excerpt), body) : text
  }

  const PA_QUOTE_STYLES = `
  .kode-pa-page :is(.kode-pa-user-bubble,.kode-pa-assistant-body),
  .kode-pa-page :is(.kode-pa-user-bubble,.kode-pa-assistant-body) :not(button,button *) {
    -webkit-user-select:text; user-select:text; -webkit-app-region:no-drag; cursor:text;
  }
  .kode-pa-page .kode-pa-quote-action { display:inline-flex; color:var(--pa-muted); }
  .kode-pa-page .kode-pa-quote { margin:0 0 6px; border-inline-start:3px solid var(--pa-accent);
    border-radius:8px; padding:7px 12px; background:color-mix(in srgb,var(--pa-ink) 5%,transparent);
    color:var(--pa-ink); font-size:13px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; }
  .kode-pa-page .kode-pa-quote-draft { display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0; }
  .kode-pa-quote-draft [data-quote-preview] { max-width:100%; }
  .kode-pa-quote-draft > :first-child { min-width:0; overflow:hidden; }
  .kode-pa-quote-draft button { flex:none; }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-dock { background:transparent; }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-dock::before { background:none; }
  `
