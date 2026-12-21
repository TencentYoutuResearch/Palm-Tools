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
          strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'data-icon': 'kode-quote-reply', 'aria-hidden': true },
          h('path', { vectorEffect: 'non-scaling-stroke', d: 'M6.9 9.15V11.7A1.55 1.55 0 0 1 5.35 13.25H3.3A1.55 1.55 0 0 1 1.75 11.7V8.55C1.75 5.45 3.5 3.4 6.15 2.65L6.6 4.05C5.05 4.65 4.1 5.85 3.9 7.6H5.35A1.55 1.55 0 0 1 6.9 9.15Z' }),
          h('path', { vectorEffect: 'non-scaling-stroke', d: 'M14.25 9.15V11.7A1.55 1.55 0 0 1 12.7 13.25H10.65A1.55 1.55 0 0 1 9.1 11.7V8.55C9.1 5.45 10.85 3.4 13.5 2.65L13.95 4.05C12.4 4.65 11.45 5.85 11.25 7.6H12.7A1.55 1.55 0 0 1 14.25 9.15Z' }))))
  }
  function installQuoteReply(ctx) {
    ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
      name: 'conversation.chat.assistant-actions', id: 'kode-quote-reply', order: 5,
    }, QuoteReplyAction))
  }
