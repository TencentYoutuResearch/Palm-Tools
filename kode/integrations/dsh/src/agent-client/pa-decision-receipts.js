  function decisionCopy(zh, en) {
    return (kodeLocaleRuntime?.getSnapshot()?.active || 'zh').startsWith('zh') ? zh : en
  }

  function PaDecisionReceipts({ revision }) {
    const [queue, setQueue] = useState({})
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [notes, setNotes] = useState({})
    const [generation, refresh] = useState(0)
    useEffect(() => {
      const controller = new AbortController()
      paRequest('/decisions', { signal: controller.signal }).then(({ data }) => {
        if (!controller.signal.aborted) setQueue(data)
      }).catch(err => {
        if (!controller.signal.aborted && err.status !== 404) setError(err.message)
      })
      return () => controller.abort()
    }, [revision, generation])

    async function submit(body) {
      setBusy(true)
      setError('')
      try {
        const id = body.request_id || body.receipt_id
        await paRequest('/decisions', { method: 'POST', body: { ...body, note: notes[id] || '' } })
        refresh(n => n + 1)
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const t = decisionCopy
    const button = (label, action, fields) => h('button', {
      key: action + label, type: 'button', className: label.startsWith('★ ') ? 'kode-pa-btn-pri' : 'kode-pa-btn-sec', disabled: busy,
      onClick: () => void submit({ action, ...fields }),
    }, label)
    const note = id => h('input', { className: 'kode-pa-inline-input', maxLength: 2000,
      placeholder: t('补充理由（可选）', 'Reason (optional)'), value: notes[id] || '',
      onChange: e => setNotes({ ...notes, [id]: e.target.value }) })
    const cards = (queue.requests || []).map(({ request_id, review, partner_id, question }) =>
      h('article', { key: request_id, className: 'kode-pa-section' },
        h('small', null, t('L2 预审 · ', 'L2 review · ') + partner_id + ' · ' + question),
        h('h4', null, review.question), h('p', null, review.reason),
        h('small', null, review.evidence), note(request_id),
        h('div', null, ...review.options.map(choice => button(
          (review.recommended_option === choice ? '★ ' : '') + choice, 'choose', { request_id, choice })))))
    const receipts = (queue.receipts || []).filter(r => !queue.feedback?.[r.receipt_id]).map(r =>
      h('details', { key: r.receipt_id, className: 'kode-pa-section' },
        h('summary', null, t('L1 · PA 已代批 · ', 'L1 · PA approved · ') + r.title),
        h('small', null, t('策略 · ', 'Policy · ') + r.policy_id),
        h('p', null, [r.answer, r.reason].filter(Boolean).join(' · ')), note(r.receipt_id),
        button(t('认可 ✓', 'Endorse ✓'), 'endorse', { receipt_id: r.receipt_id }),
        button(t('推翻 ↩', 'Override ↩'), 'override', { receipt_id: r.receipt_id })))
    const policies = (queue.policies || []).filter(row => row.promotable || row.policy.candidate).map(({ policy: p, promotable }) =>
      h('article', { key: p.policy_id, className: 'kode-pa-section' },
        h('strong', null, p.scope + ' · ' + p.trigger_condition), h('p', null, p.decision_rule.replace('\nWhy: ', t('\n理由：', '\nWhy: '))),
        button(promotable ? t('确认晋升至 L1', 'Promote to L1') : t('确认 L2 策略', 'Confirm L2 policy'),
          promotable ? 'promote' : 'confirm', { policy_id: p.policy_id }),
        !promotable && button(t('忽略', 'Dismiss'), 'dismiss', { policy_id: p.policy_id })))
    if (!error && !cards.length && !receipts.length && !policies.length) return null
    return h('section', { className: 'kode-pa-decisions', 'aria-label': t('决策与回执', 'Decisions and receipts') },
      h('style', null, `
        .kode-pa-decisions { display: grid; gap: 12px; min-width: 0; }
        .kode-pa-decisions h4, .kode-pa-decisions p { margin: 6px 0; white-space: pre-wrap; }
        .kode-pa-decisions h4 { font-size: 16px; }
        .kode-pa-decisions small { display: block; color: var(--pa-ink-2); font-size: 12px; }
        .kode-pa-decisions summary { font-weight: 600; cursor: pointer; }
        .kode-pa-decisions details[open] summary { margin-bottom: 8px; }
        .kode-pa-decisions input { margin-top: 10px; min-height: 34px; }
        .kode-pa-decisions button { margin: 10px 8px 0 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; height: auto; min-height: 32px; }
        .kode-pa-decisions .kode-pa-btn-pri { background: var(--pa-accent); color: var(--pa-accent-ink); }
      `),
      error && h('p', { role: 'alert' }, error), ...cards, ...receipts, ...policies)
  }
