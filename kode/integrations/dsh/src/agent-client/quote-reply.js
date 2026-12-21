  // Quote reply rides the Chat renderer's `conversation.chat.assistant-actions`
  // slot, whose owner now carries the finalized message text and clock.
  // inputActions.insertQuote() is the official composer API: the exact text is
  // serialized as a Markdown blockquote into the sent prompt, while the
  // QuoteSummary keeps the composer preview short, sourced and removable.
  const QUOTE_REPLY_EXCERPT = 160
  function quoteReplyExcerpt(text) {
    const line = text.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim()
    const chars = Array.from(line)
    return chars.length > QUOTE_REPLY_EXCERPT ? chars.slice(0, QUOTE_REPLY_EXCERPT).join('') + '…' : line
  }
  function quoteReplyClock(time) {
    if (!Number.isFinite(time) || time <= 0) return ''
    const date = new Date(time)
    if (Number.isNaN(date.getTime())) return ''
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
  }
  function quoteReplySummary(text, time, messageId) {
    const detail = [quoteReplyClock(time), messageId == null ? '' : String(messageId)].filter(Boolean).join(' · ')
    return {
      label: kodeT('引用回复'),
      title: kodeT('引用消息'),
      ...(detail ? { detail } : {}),
      body: quoteReplyExcerpt(text),
    }
  }
  function QuoteReplyAction({ text, time, messageId, inputActions }) {
    if (typeof text !== 'string' || !text.trim() || typeof inputActions?.insertQuote !== 'function') return null
    const label = kodeT('引用回复')
    return h(Tooltip, { label, side: 'bottom', delayMs: 350, portal: true },
      h('button', { type: 'button', className: 'kode-quote-reply-action', 'aria-label': label,
        'data-kode-quote-reply': true,
        onClick: () => { inputActions.insertQuote(text, quoteReplySummary(text, time, messageId)) } },
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M6.4 3.2 2.4 7l4 3.8' }),
          h('path', { d: 'M2.6 7h6.2a4 4 0 0 1 4 4v1.2' }),
          h('path', { d: 'M5 11.6h6.2' }))))
  }
  function installQuoteReply(ctx) {
    ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
      name: 'conversation.chat.assistant-actions', id: 'kode-quote-reply', order: 5,
    }, QuoteReplyAction))
  }
