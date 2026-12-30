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
      key: action + label, type: 'button', className: 'kode-pa-seg-btn', disabled: busy,
      onClick: () => void submit({ action, ...fields }),
    }, label)
    const note = id => h('input', { className: 'kode-pa-inline-input', maxLength: 2000,
      placeholder: t('补充理由（可选）', 'Reason (optional)'), value: notes[id] || '',
      onChange: e => setNotes({ ...notes, [id]: e.target.value }) })
    const cards = (queue.requests || []).map(({ request_id, review, partner_id, question }) =>
      h('article', { key: request_id, className: 'kode-pa-section' },
        h('small', null, partner_id + ' · ' + question),
        h('h4', null, review.question), h('p', null, review.reason),
        h('small', null, review.evidence), note(request_id),
        h('div', null, ...review.options.map(choice => button(
          (review.recommended_option === choice ? '★ ' : '') + choice, 'choose', { request_id, choice })))))
    const receipts = (queue.receipts || []).filter(r => !queue.feedback?.[r.receipt_id]).map(r =>
      h('details', { key: r.receipt_id, className: 'kode-pa-section' },
        h('summary', null, t('PA 已代批 · 策略 ', 'PA approved · policy ') + r.policy_id + ' · ' + r.title),
        h('p', null, [r.answer, r.reason].filter(Boolean).join(' · ')), note(r.receipt_id),
        button(t('认可 ✓', 'Endorse ✓'), 'endorse', { receipt_id: r.receipt_id }),
        button(t('推翻 ↩', 'Override ↩'), 'override', { receipt_id: r.receipt_id })))
    const policies = (queue.policies || []).filter(row => row.promotable || row.policy.candidate).map(({ policy: p, promotable }) =>
      h('article', { key: p.policy_id, className: 'kode-pa-section' },
        h('strong', null, p.scope + ' · ' + p.trigger_condition), h('p', null, p.decision_rule),
        button(promotable ? t('确认晋升至 L1', 'Promote to L1') : t('确认 L2 策略', 'Confirm L2 policy'),
          promotable ? 'promote' : 'confirm', { policy_id: p.policy_id }),
        !promotable && button(t('忽略', 'Dismiss'), 'dismiss', { policy_id: p.policy_id })))
    if (!error && !cards.length && !receipts.length && !policies.length) return null
    return h('section', { 'aria-label': t('决策与回执', 'Decisions and receipts') },
      error && h('p', { role: 'alert' }, error), ...cards, ...receipts, ...policies)
  }
