  // Shared Kode Memory ("共享记忆"): owner approval queue + approved facts browser.
  const MEMORY_KIND_LABELS = { gotcha: '踩坑', invariant: '硬规则', recipe: '配方', dead_end: '死胡同', preference: '偏好' }
  // Agent- and user-authored text (titles, bodies, paths, names) renders through MemoryText, so the
  // `h` wrapper never translates a value that happens to equal a dictionary key.
  function MemoryText({ value }) { return value ?? '' }
  function memorySubjectLabel(subject, key) {
    if (subject?.type === 'auto_digest' || key === 'auto_digest' || key?.startsWith?.('auto_digest:')) return kodeT('自动总结')
    if (subject?.type === 'bot') return subject.bot_name || subject.bot_id
    // The bridge presents every non-bot scope as a project; the shared space is one of them.
    if (subject?.project_name && subject.project_name !== 'shared') return subject.project_name
    if (subject?.project_name === 'shared') return kodeT('共享记忆')
    if (key?.startsWith?.('project:')) return key.slice(8)
    if (key?.startsWith?.('bot:')) return key.slice(4)
    return kodeT('共享记忆')
  }

  function canonicalEnergyKey(author, subject) {
    const raw = typeof author === 'string' ? author.trim() : ''
    if (subject?.type === 'auto_digest' || raw === 'auto_digest' || raw.startsWith('auto_digest')) return 'auto_digest'
    if (subject?.type === 'bot' && subject.bot_id) return `bot:${subject.bot_id}`
    if (subject?.project_name && subject.project_name !== 'shared') return `project:${subject.project_name}`
    if (raw.startsWith('bot:') && raw.length > 4) return raw
    if (raw.startsWith('project:') && raw !== 'project:shared' && raw.length > 8) return raw
    return 'shared'
  }

  function canonicalMemoryItemKey(item, authorSubjectMap) {
    if (!item) return 'shared'
    const rawAuthor = typeof item.author === 'string' ? item.author.trim() : ''
    if (rawAuthor.startsWith('auto_digest')) return 'auto_digest'
    const subject = item.subject?.type === 'bot' || item.subject?.type === 'auto_digest'
      ? item.subject
      : (authorSubjectMap?.get?.(rawAuthor) ?? item.subject)
    if (rawAuthor || subject) return canonicalEnergyKey(rawAuthor, subject)
    return canonicalEnergyKey(item.scope, item.scope_subject)
  }

  function energyGroupRank(key) {
    if (key.startsWith('bot:')) return 0
    if (key === 'auto_digest') return 1
    if (key.startsWith('project:')) return 2
    return 3
  }

  function normalizeEnergyAuthors(rows, fallbackMax = 15) {
    const groups = new Map()
    const defaultMax = typeof fallbackMax === 'number' && fallbackMax > 0 ? fallbackMax : 15
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue
      const key = canonicalEnergyKey(row.author, row.subject)
      const maxVal = typeof row.max === 'number' && row.max > 0 ? row.max : defaultMax
      const energyVal = typeof row.energy === 'number' && Number.isFinite(row.energy) ? row.energy : maxVal
      const subject = key === 'auto_digest'
        ? { type: 'auto_digest' }
        : (row.subject && typeof row.subject === 'object' ? row.subject : null)
      const prev = groups.get(key)
      if (!prev) {
        groups.set(key, { key, author: key, energy: energyVal, max: maxVal, subject })
      } else {
        prev.energy = Math.min(prev.energy, energyVal)
        prev.max = Math.max(prev.max, maxVal)
        if (key !== 'auto_digest' && subject && (
          !prev.subject
          || (subject.type === 'bot' && (!prev.subject.bot_name || !prev.subject.bot_avatar) && (subject.bot_name || subject.bot_avatar))
          || (subject.project_name && !prev.subject.project_name)
        )) {
          prev.subject = { ...prev.subject, ...subject }
        }
      }
    }
    const items = [...groups.values()].map(entry => {
      const label = memorySubjectLabel(entry.subject, entry.key)
      const ratio = Math.max(0, Math.min(1, entry.max > 0 ? entry.energy / entry.max : 1))
      const deducted = entry.energy < entry.max
      const state = ratio < 0.35 ? 'low' : deducted ? 'deducted' : 'full'
      return { ...entry, label, ratio, deducted, state }
    })
    items.sort((a, b) => {
      if (a.deducted !== b.deducted) return a.deducted ? -1 : 1
      if (a.deducted && b.deducted && a.energy !== b.energy) return a.energy - b.energy
      const rankDiff = energyGroupRank(a.key) - energyGroupRank(b.key)
      if (rankDiff !== 0) return rankDiff
      return a.label.localeCompare(b.label) || a.key.localeCompare(b.key)
    })
    return items
  }

  function shouldShowAuthorChip(scopeSubject, authorSubject, scope, author) {
    const sameBot = scopeSubject?.type === 'bot' && authorSubject?.type === 'bot'
      && Boolean(scopeSubject.bot_id) && scopeSubject.bot_id === authorSubject.bot_id
    if (sameBot) return false
    if (authorSubject?.type === 'bot' && authorSubject.bot_id && scope === `bot:${authorSubject.bot_id}`) return false
    const scopeLabel = memorySubjectLabel(scopeSubject, scope)
    const authorLabel = memorySubjectLabel(authorSubject, author)
    return Boolean(
      authorSubject?.type === 'bot'
      || authorSubject?.type === 'auto_digest'
      || author === 'auto_digest'
      || author?.startsWith?.('auto_digest:')
      || (memoryNamedAuthor(authorSubject) && authorLabel !== scopeLabel)
      || (author && authorLabel !== scopeLabel && authorLabel !== kodeT('共享记忆')),
    )
  }

  function memorySessionTarget(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed) return ''
    return trimmed.includes('/') ? trimmed.split('/').pop() : trimmed
  }

  // `differ` names the fields whose values differ between the entries an audit finding compares.
  function MemorySources({ item, host = 'local', openSession, differ, health, rationale, onRefClick, refMap }) {
    const sessionRaw = typeof item.session === 'string' ? item.session.trim() : ''
    const sessionTarget = memorySessionTarget(sessionRaw)
    const canOpenSession = host === 'local' && Boolean(sessionTarget) && typeof openSession === 'function'
    const appliesTo = Array.isArray(item.applies_to) ? item.applies_to.filter(Boolean) : []
    const evidence = Array.isArray(item.evidence) ? item.evidence.filter(Boolean) : []
    const contributors = Array.isArray(item.contributors) ? item.contributors.filter(Boolean) : []
    const contradicts = Array.isArray(item.contradicts)
      ? [...new Set(item.contradicts.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))]
      : []
    const related = Array.isArray(item.related)
      ? [...new Set(item.related.map(id => (typeof id === 'string' ? id.trim() : '')).filter(id => id && !contradicts.includes(id)))]
      : []
    const rationaleText = typeof rationale === 'string' ? rationale.trim() : ''
    const hasHealth = Boolean(health)
    const detailCount = (sessionRaw ? 1 : 0) + appliesTo.length + evidence.length + contributors.length + (item.ttl_days ? 1 : 0) + related.length + contradicts.length
    const hasDetails = detailCount > 0 || Boolean(health?.last_verified_at || health?.last_used_at || health?.needs_review)
    const hasSourceRow = Boolean(sessionRaw || detailCount || hasHealth)
    const [open, setOpen] = useState(() => Boolean(differ && differ.size > 0))
    if (!rationaleText && !hasSourceRow) return null
    const sourcePillLabel = sessionRaw ? kodeT('来源会话') : hasHealth ? kodeT('健康记录') : kodeT('溯源信息')
    return h('div', { className: 'kode-mem-sections is-meta kode-memory-sources', role: 'list' },
      rationaleText && h('div', { className: 'kode-mem-section-row kode-memory-rationale-row', 'data-section': 'meta', role: 'listitem' },
        h('div', { className: 'kode-mem-section-rail' },
          h('span', { className: 'kode-mem-section-pill', 'data-key': 'meta' }, kodeT('提议理由'))),
        h('div', { className: 'kode-mem-section-content' },
          h('p', { className: 'kode-memory-rationale-text' }, h(MemoryText, { value: rationaleText })))),
      hasSourceRow && h('div', { className: 'kode-mem-section-row kode-memory-source-section-row', 'data-section': 'meta', role: 'listitem' },
        h('div', { className: 'kode-mem-section-rail' },
          h('span', { className: 'kode-mem-section-pill', 'data-key': 'meta' }, sourcePillLabel)),
        h('div', { className: 'kode-mem-section-content' },
          h('div', { className: 'kode-memory-meta-row-main' },
            hasHealth && h('span', { className: 'kode-memory-health-summary', 'data-warn': health.needs_review ? 'true' : undefined },
              kodeT('采用 {used} · 存疑 {flagged}', { used: health.useful_count ?? 0, flagged: health.invalid_count ?? 0 })),
            contradicts.length > 0 && h('button', {
              type: 'button',
              className: 'kode-memory-conflict-pill',
              'aria-expanded': open,
              onClick: () => setOpen(value => !value),
            }, '⚠ ', kodeT('冲突 ({n})', { n: contradicts.length })),
            sessionRaw && (canOpenSession
              ? h('button', {
                  type: 'button',
                  className: 'kode-memory-session-link',
                  title: kodeT('打开来源会话') + ': ' + sessionRaw,
                  onClick: () => void openSession(sessionTarget),
                }, '↗ ', h(MemoryText, { value: sessionTarget }))
              : h('span', { className: 'kode-memory-source-pill', title: sessionRaw }, h(MemoryText, { value: sessionTarget }))),
            appliesTo.length > 0 && h('span', { className: 'kode-memory-path-chip', title: appliesTo[0] },
              h(MemoryText, { value: appliesTo[0] })),
            appliesTo.length > 1 && h('span', { className: 'kode-memory-path-more' },
              kodeT('+{n} 路径', { n: appliesTo.length - 1 })),
            hasDetails && h('button', {
              type: 'button',
              className: 'kode-memory-detail-toggle',
              'aria-expanded': open,
              onClick: () => setOpen(value => !value),
            }, hasHealth
              ? (open ? kodeT('收起详情') : kodeT('详情与复核记录'))
              : (open ? kodeT('收起溯源') : kodeT('溯源与依据 ({n})', { n: detailCount })))))),
      open && hasDetails && h('div', { className: 'kode-memory-detail-box' },
        contradicts.length > 0 && h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('contradicts') || undefined },
          h('span', { className: 'kode-memory-detail-k is-conflict' }, kodeT('冲突记忆')),
          h('span', { className: 'kode-memory-detail-refs' },
            ...contradicts.map(refId => h(MemoryRefChip, { key: `con-${refId}`, id: refId, relation: 'contradicts', onRefClick, refMap })))),
        related.length > 0 && h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('related') || undefined },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('关联记忆')),
          h('span', { className: 'kode-memory-detail-refs' },
            ...related.map(refId => h(MemoryRefChip, { key: `rel-${refId}`, id: refId, relation: 'related', onRefClick, refMap })))),
        sessionRaw && h('div', { className: 'kode-memory-detail-kv' },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('来源会话')),
          canOpenSession
            ? h('button', {
                type: 'button',
                className: 'kode-memory-session-link is-full',
                title: kodeT('打开来源会话'),
                onClick: () => void openSession(sessionTarget),
              }, h(MemoryText, { value: sessionRaw }))
            : h('span', { className: 'kode-memory-source-value' }, h(MemoryText, { value: sessionRaw }))),
        appliesTo.length > 0 && h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('applies_to') || undefined },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('适用路径')),
          h('span', { className: 'kode-memory-detail-paths' },
            ...appliesTo.map((path, index) => h('code', { key: index, className: 'kode-memory-path-chip' }, h(MemoryText, { value: path }))))),
        evidence.length > 0 && h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('evidence') || undefined },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('依据')),
          h('span', { className: 'kode-memory-detail-v' }, h(MemoryText, { value: evidence.join(' · ') }))),
        contributors.length > 0 && h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('contributors') || undefined },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('共同提议')),
          h('span', { className: 'kode-memory-detail-v' }, h(MemoryText, { value: contributors.join(' · ') }))),
        item.ttl_days ? h('div', { className: 'kode-memory-detail-kv', 'data-diff': differ?.has('ttl_days') || undefined },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('有效期 {n} 天', { n: item.ttl_days })),
          h('span', { className: 'kode-memory-detail-v' }, '')) : null,
        hasHealth && h('div', { className: 'kode-memory-detail-kv kode-memory-health-detail' },
          h('span', { className: 'kode-memory-detail-k' }, kodeT('健康记录')),
          h('span', { className: 'kode-memory-detail-v' },
            health.needs_review && h('strong', null, health.expired ? kodeT('已到期，复核前暂停使用') : kodeT('待复核'), ' · '),
            kodeT('已采用 {used} 次 · 存疑 {flagged} 次', { used: health.useful_count ?? 0, flagged: health.invalid_count ?? 0 }),
            health.last_verified_at ? ' · ' + kodeT('最近复核') + ' ' + formatMemoryTime(health.last_verified_at) : '',
            health.last_used_at ? ' · ' + kodeT('最近采用') + ' ' + formatMemoryTime(health.last_used_at) : ''))))
  }
  function safeMemoryUrl(raw) {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed || /[\u0000-\u0020\u007f]/.test(trimmed)) return null
    if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return null
    return trimmed
  }
  function memoryRefShortId(id) {
    if (typeof memoryShortId === 'function') return memoryShortId(id)
    const value = String(id ?? '')
    return value.length > 14 ? '…' + value.slice(-10) : value
  }
  const MEMORY_REF_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/
  const MEMORY_BARE_PATH_CHAR = /^[A-Za-z0-9_.@~*:/\\-]$/
  // Linear O(n) inline AST scanner with monotonic delimiter cursors: guarantees worst-case O(n)
  // even on adversarial inputs (e.g. 32KiB of repeated '[' or '[abc](' or spaces) while preserving
  // exact [start, end) offsets for syntax-safe diff projection.
  function parseMemoryInlineAst(raw, baseOffset = 0, depth = 0) {
    const src = String(raw ?? '')
    const len = src.length
    const nodes = []
    if (!len) return nodes
    const pushText = (from, to) => {
      if (to <= from) return
      const value = src.slice(from, to)
      const prev = nodes.at(-1)
      if (prev?.type === 'text' && prev.end === baseOffset + from) {
        prev.value += value
        prev.end = baseOffset + to
      } else {
        nodes.push({ type: 'text', start: baseOffset + from, end: baseOffset + to, value })
      }
    }
    let pos = 0, textStart = 0
    let nextTick = -1, nextNewline = -1, nextRefClose = -1, nextBrOpen = -1, nextBrClose = -1, nextParenClose = -1, nextBoldClose = -1
    const findNext = (cached, needle, from) => {
      if (cached === Infinity) return Infinity
      if (cached >= from) return cached
      const idx = src.indexOf(needle, from)
      return idx === -1 ? Infinity : idx
    }
    while (pos < len) {
      const ch = src[pos]
      // 1. Inline code span `...` (single line)
      if (ch === '`') {
        nextTick = findNext(nextTick, '`', pos + 1)
        nextNewline = findNext(nextNewline, '\n', pos + 1)
        if (nextTick < nextNewline && nextTick > pos + 1) {
          pushText(textStart, pos)
          nodes.push({
            type: 'code',
            start: baseOffset + pos,
            end: baseOffset + nextTick + 1,
            innerStart: baseOffset + pos + 1,
            innerEnd: baseOffset + nextTick,
            value: src.slice(pos + 1, nextTick),
          })
          pos = nextTick + 1
          textStart = pos
          continue
        }
        pos++
        continue
      }
      // 2. Memory reference [[id]] or [[id|label]]
      if (ch === '[' && src[pos + 1] === '[') {
        nextRefClose = findNext(nextRefClose, ']]', pos + 2)
        nextNewline = findNext(nextNewline, '\n', pos + 2)
        if (nextRefClose < nextNewline && nextRefClose - pos <= 256) {
          const body = src.slice(pos + 2, nextRefClose)
          const pipe = body.indexOf('|')
          const refId = pipe >= 0 ? body.slice(0, pipe) : body
          const label = pipe >= 0 ? body.slice(pipe + 1).trim() : ''
          if (MEMORY_REF_ID_RE.test(refId) && !body.includes('[')) {
            pushText(textStart, pos)
            nodes.push({
              type: 'ref',
              start: baseOffset + pos,
              end: baseOffset + nextRefClose + 2,
              id: refId,
              label,
            })
            pos = nextRefClose + 2
            textStart = pos
            continue
          }
        }
        pos++
        continue
      }
      // 3. Markdown link [label](url) or image ![alt](url) (downgraded to safe link / blocked text)
      if (ch === '[' || (ch === '!' && src[pos + 1] === '[')) {
        const isImage = ch === '!'
        const brStart = isImage ? pos + 1 : pos
        nextBrClose = findNext(nextBrClose, ']', brStart + 1)
        nextNewline = findNext(nextNewline, '\n', brStart + 1)
        nextBrOpen = findNext(nextBrOpen, '[', brStart + 1)
        if (nextBrClose < nextNewline && nextBrClose > brStart + 1 && nextBrClose < nextBrOpen && src[nextBrClose + 1] === '(') {
          const urlOpen = nextBrClose + 2
          nextParenClose = findNext(nextParenClose, ')', urlOpen)
          if (nextParenClose < nextNewline && nextParenClose > urlOpen && nextParenClose - urlOpen <= 2048) {
            const url = src.slice(urlOpen, nextParenClose)
            if (!/\s/.test(url)) {
              pushText(textStart, pos)
              nodes.push({
                type: 'link',
                start: baseOffset + pos,
                end: baseOffset + nextParenClose + 1,
                isImage,
                labelStart: baseOffset + brStart + 1,
                labelEnd: baseOffset + nextBrClose,
                label: src.slice(brStart + 1, nextBrClose),
                urlStart: baseOffset + urlOpen,
                urlEnd: baseOffset + nextParenClose,
                url,
              })
              pos = nextParenClose + 1
              textStart = pos
              continue
            }
          }
        }
        pos++
        continue
      }
      // 4. Bare path protection (e.g. foo_bar/baz_qux, crates/**/src/my_file.rs)
      if ((pos === 0 || /[\s(（]/.test(src[pos - 1])) && MEMORY_BARE_PATH_CHAR.test(ch) && ch !== '*') {
        let end = pos
        let hasSlash = false
        while (end < len && MEMORY_BARE_PATH_CHAR.test(src[end])) {
          if (src[end] === '/' || src[end] === '\\') hasSlash = true
          end++
        }
        if (hasSlash) {
          const candidate = src.slice(pos, end)
          if (!candidate.includes('://') && /[A-Za-z0-9]/.test(candidate)) {
            pos = end
            continue
          }
        }
      }
      // 5. Bold **...** (single line, bounded nesting)
      if (ch === '*' && src[pos + 1] === '*' && depth < 3) {
        nextBoldClose = findNext(nextBoldClose, '**', pos + 2)
        nextNewline = findNext(nextNewline, '\n', pos + 2)
        if (nextBoldClose < nextNewline && nextBoldClose > pos + 2) {
          const inner = src.slice(pos + 2, nextBoldClose)
          if (inner.trim() && !inner.startsWith('*') && !inner.endsWith('*')) {
            pushText(textStart, pos)
            nodes.push({
              type: 'strong',
              start: baseOffset + pos,
              end: baseOffset + nextBoldClose + 2,
              innerStart: baseOffset + pos + 2,
              innerEnd: baseOffset + nextBoldClose,
              children: parseMemoryInlineAst(inner, baseOffset + pos + 2, depth + 1),
            })
            pos = nextBoldClose + 2
            textStart = pos
            continue
          }
        }
        pos += 2
        continue
      }
      pos++
    }
    pushText(textStart, len)
    return nodes
  }
  function MemoryRefChip({ id, label = '', relation, onRefClick, refMap }) {
    const refId = String(id ?? '').trim()
    const rawLabel = String(label ?? '').trim()
    const resolvedTitle = rawLabel || (refMap?.get?.(refId)?.title ? shortMemoryTitle(refMap.get(refId).title).slice(0, 24) : '')
    const shortTag = memoryRefShortId(refId)
    const displayLabel = resolvedTitle || shortTag
    const showCodeTail = Boolean(resolvedTitle && resolvedTitle !== shortTag)
    const refTitle = rawLabel ? `${rawLabel} (${refId})` : refId
    const chipClass = relation === 'contradicts' ? 'kode-mem-ref-chip is-contradicts' : 'kode-mem-ref-chip'
    const chipChildren = [
      h(MemoryText, { key: 'a', value: '↗ ' + displayLabel }),
      showCodeTail ? h('code', { key: 'c' }, h(MemoryText, { value: shortTag })) : null,
    ].filter(Boolean)
    return typeof onRefClick === 'function'
      ? h('button', {
          type: 'button',
          className: chipClass,
          'data-ref-id': refId,
          'data-relation': relation || undefined,
          title: refTitle,
          onClick: event => {
            event?.stopPropagation?.()
            return onRefClick({ id: refId, label: rawLabel, opener: event?.currentTarget ?? null })
          },
        }, ...chipChildren)
      : h('span', {
          className: `${chipClass} is-static`,
          'data-ref-id': refId,
          'data-relation': relation || undefined,
          title: refTitle,
        }, ...chipChildren)
  }
  function renderMemoryRefNode(node, opts, key) {
    return h(MemoryRefChip, {
      key,
      id: node.id,
      label: node.label,
      relation: node.relation,
      onRefClick: opts?.onRefClick,
      refMap: opts?.refMap,
    })
  }
  function renderMemoryInlineAst(ast, opts, keyPrefix = 'i') {
    const out = []
    for (let i = 0; i < ast.length; i++) {
      const node = ast[i]
      const key = `${keyPrefix}-${i}`
      if (node.type === 'text') {
        out.push(h(MemoryText, { key, value: node.value }))
      } else if (node.type === 'code') {
        out.push(h('code', { key }, h(MemoryText, { value: node.value })))
      } else if (node.type === 'ref') {
        out.push(renderMemoryRefNode(node, opts, key))
      } else if (node.type === 'link') {
        const safeUrl = safeMemoryUrl(node.url)
        if (safeUrl) {
          out.push(h('a', {
            key,
            className: node.isImage ? 'kode-mem-md-link is-image-fallback' : 'kode-mem-md-link',
            href: safeUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, node.isImage
            ? h(React.Fragment, null, '[', kodeT('图片'), ': ', h(MemoryText, { value: node.label }), ']')
            : h(MemoryText, { value: node.label })))
        } else {
          out.push(h('span', { key, className: 'kode-mem-md-blocked' }, h(MemoryText, { value: node.label })))
        }
      } else if (node.type === 'strong') {
        out.push(h('strong', { key }, ...renderMemoryInlineAst(node.children, opts, `${key}-s`)))
      }
    }
    return out
  }
  function memoryInline(text, opts) {
    return renderMemoryInlineAst(parseMemoryInlineAst(text, 0, 0), opts, 'i')
  }
  function annotateDiffRuns(runs) {
    const out = []
    let cursor = 0
    for (const run of runs ?? []) {
      const text = String(run?.text ?? '')
      if (!text) continue
      out.push({ type: run.type, start: cursor, end: cursor + text.length, text })
      cursor += text.length
    }
    return { fullText: out.map(r => r.text).join(''), runs: out }
  }
  function rangeHasChange(offsetRuns, start, end) {
    if (end <= start) return false
    // Binary search for first run with run.end > start
    let lo = 0, hi = offsetRuns.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (offsetRuns[mid].end <= start) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < offsetRuns.length && offsetRuns[i].start < end; i++) {
      if (offsetRuns[i].type !== 'same') return true
    }
    return false
  }
  function sliceTextWithDiffRuns(text, baseOffset, offsetRuns, mark, keyPrefix, wrapSameFragment = false) {
    const end = baseOffset + text.length
    if (!text) return []
    const markClass = mark === 'del' ? 'kode-mem-diff-del' : 'kode-mem-diff-add'
    let lo = 0, hi = offsetRuns.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (offsetRuns[mid].end <= baseOffset) lo = mid + 1
      else hi = mid
    }
    const out = []
    let cursor = baseOffset, idx = 0
    for (let i = lo; i < offsetRuns.length && offsetRuns[i].start < end; i++) {
      const run = offsetRuns[i]
      const segStart = Math.max(cursor, run.start)
      const segEnd = Math.min(end, run.end)
      if (segEnd <= segStart) continue
      const piece = text.slice(segStart - baseOffset, segEnd - baseOffset)
      const key = `${keyPrefix}-${idx++}`
      if (run.type === 'same') {
        out.push(wrapSameFragment ? h(React.Fragment, { key }, h(MemoryText, { value: piece })) : h(MemoryText, { key, value: piece }))
      } else {
        out.push(h(mark, { key, className: markClass }, h(MemoryText, { value: piece })))
      }
      cursor = segEnd
    }
    if (cursor < end) {
      const piece = text.slice(cursor - baseOffset)
      const key = `${keyPrefix}-tail`
      out.push(wrapSameFragment ? h(React.Fragment, { key }, h(MemoryText, { value: piece })) : h(MemoryText, { key, value: piece }))
    }
    return out
  }
  function renderInlineAstWithDiff(ast, offsetRuns, mark, opts, keyPrefix = 'd', wrapSameFragment = false) {
    const markClass = mark === 'del' ? 'kode-mem-diff-del' : 'kode-mem-diff-add'
    const out = []
    for (let i = 0; i < ast.length; i++) {
      const node = ast[i]
      const key = `${keyPrefix}-${i}`
      if (node.type === 'text') {
        out.push(...sliceTextWithDiffRuns(node.value, node.start, offsetRuns, mark, key, wrapSameFragment))
      } else if (node.type === 'code') {
        const innerChanged = rangeHasChange(offsetRuns, node.innerStart, node.innerEnd)
        const outerChanged = rangeHasChange(offsetRuns, node.start, node.end)
        const codeEl = h('code', { key },
          ...(innerChanged
            ? sliceTextWithDiffRuns(node.value, node.innerStart, offsetRuns, mark, `${key}-c`, false)
            : [h(MemoryText, { key: 'v', value: node.value })]))
        out.push(!innerChanged && outerChanged ? h(mark, { key: `${key}-m`, className: markClass }, codeEl) : codeEl)
      } else if (node.type === 'ref') {
        const chip = renderMemoryRefNode(node, opts, `${key}-chip`)
        out.push(rangeHasChange(offsetRuns, node.start, node.end)
          ? h(mark, { key, className: markClass }, chip)
          : chip)
      } else if (node.type === 'link') {
        const safeUrl = safeMemoryUrl(node.url)
        const urlChanged = rangeHasChange(offsetRuns, node.urlStart, node.urlEnd)
        const labelChanged = rangeHasChange(offsetRuns, node.labelStart, node.labelEnd)
        const labelNodes = !urlChanged && labelChanged
          ? sliceTextWithDiffRuns(node.label, node.labelStart, offsetRuns, mark, `${key}-lb`, false)
          : [h(MemoryText, { key: 'v', value: node.label })]
        const linkEl = safeUrl
          ? h('a', {
              key: `${key}-a`,
              className: node.isImage ? 'kode-mem-md-link is-image-fallback' : 'kode-mem-md-link',
              href: safeUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, node.isImage
              ? h(React.Fragment, null, '[', kodeT('图片'), ': ', ...labelNodes, ']')
              : h(React.Fragment, null, ...labelNodes))
          : h('span', { key: `${key}-b`, className: 'kode-mem-md-blocked' }, ...labelNodes)
        out.push(urlChanged ? h(mark, { key, className: markClass }, linkEl) : linkEl)
      } else if (node.type === 'strong') {
        const innerChanged = rangeHasChange(offsetRuns, node.innerStart, node.innerEnd)
        const outerChanged = rangeHasChange(offsetRuns, node.start, node.end)
        const strongEl = h('strong', { key },
          ...renderInlineAstWithDiff(node.children, offsetRuns, mark, opts, `${key}-s`, false))
        out.push(!innerChanged && outerChanged ? h(mark, { key: `${key}-m`, className: markClass }, strongEl) : strongEl)
      }
    }
    return out
  }
  function memoryDiffBody(runs, mark, opts) {
    const { fullText, runs: offsetRuns } = annotateDiffRuns(runs)
    if (!fullText) return Array.isArray(runs) ? runs.slice(0, 0) : []
    const rendered = renderInlineAstWithDiff(parseMemoryInlineAst(fullText, 0, 0), offsetRuns, mark, opts, 'db', true)
    return Array.isArray(runs) ? runs.slice(0, 0).concat(rendered) : rendered
  }
  const MEMORY_FENCE_OPEN = /^(\s*)(`{3,}|~{3,})([A-Za-z0-9_+-]*)\s*$/
  const MEMORY_SECTION_HEAD = /^\*\*(Rule|Why|How):\*\*[ \t]*(.*)$/
  const MEMORY_SECTION_ORDER = { Rule: 0, Why: 1, How: 2 }
  const MEMORY_UL_ITEM = /^(\s*)([-*+]\s+)(.*)$/
  const MEMORY_OL_ITEM = /^(\s*)(\d+\.\s+)(.*)$/
  function leadingSpaces(line) {
    let n = 0
    while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n += line[n] === '\t' ? 2 : 1
    return n
  }
  function computeLineOffsets(lines) {
    const offsets = new Array(lines.length)
    let cursor = 0
    for (let i = 0; i < lines.length; i++) {
      offsets[i] = cursor
      cursor += lines[i].length + 1
    }
    return offsets
  }
  function memoryFenceClose(line, fence) {
    const trimmed = line.trim()
    return trimmed.length >= fence.length && trimmed[0] === fence[0] && [...trimmed].every(ch => ch === fence[0])
  }
  function consumeMemoryFence(lines, lineOffsets, startIndex) {
    const openMatch = lines[startIndex]?.match(MEMORY_FENCE_OPEN)
    if (!openMatch) return null
    const indent = openMatch[1].length
    const fence = openMatch[2]
    const lang = openMatch[3] || 'text'
    const codeLines = []
    const codeEntries = []
    let i = startIndex + 1
    while (i < lines.length && !memoryFenceClose(lines[i], fence)) {
      const rawLine = lines[i]
      const trimBy = indent > 0 && rawLine.startsWith(' '.repeat(indent)) ? indent : 0
      const text = trimBy ? rawLine.slice(trimBy) : rawLine
      codeLines.push(text)
      codeEntries.push({ text, offset: (lineOffsets ? lineOffsets[i] : 0) + trimBy })
      i++
    }
    if (i < lines.length) i++
    return {
      block: { type: 'code', lang, code: codeLines.join('\n'), codeEntries, lineCount: codeLines.length },
      nextIndex: i,
    }
  }
  function parseMemoryList(lines, lineOffsets, startIndex, baseIndent, depth = 0) {
    const firstLine = lines[startIndex]
    const firstUl = firstLine.match(MEMORY_UL_ITEM)
    const firstOl = !firstUl ? firstLine.match(MEMORY_OL_ITEM) : null
    if (!firstUl && !firstOl) return null
    const ordered = Boolean(firstOl)
    const itemRe = ordered ? MEMORY_OL_ITEM : MEMORY_UL_ITEM
    const parsedStart = ordered ? Number.parseInt(firstOl[2], 10) : 1
    const start = Number.isFinite(parsedStart) ? parsedStart : 1
    const items = []
    let i = startIndex
    while (i < lines.length) {
      const itemMatch = lines[i].match(itemRe)
      if (!itemMatch || leadingSpaces(lines[i]) !== baseIndent) break
      const prefixLen = itemMatch[1].length + itemMatch[2].length
      const item = {
        lines: [{ text: itemMatch[3], offset: (lineOffsets ? lineOffsets[i] : 0) + prefixLen }],
        blocks: [],
      }
      i++
      while (i < lines.length) {
        let k = i
        while (k < lines.length && !lines[k].trim()) k++
        if (k >= lines.length) break
        const nextLine = lines[k]
        const nextIndent = leadingSpaces(nextLine)
        // Nested sublist (same-type or mixed UL/OL at deeper indent); cap at depth < 6
        // (7 nesting levels total: depth 0..6) to guard against stack overflow on adversarial input.
        if (depth < 6 && nextIndent > baseIndent && (MEMORY_UL_ITEM.test(nextLine) || MEMORY_OL_ITEM.test(nextLine))) {
          const sub = parseMemoryList(lines, lineOffsets, k, nextIndent, depth + 1)
          if (sub) {
            item.blocks.push(sub.block)
            i = sub.nextIndex
            continue
          }
        }
        // Fenced code block continuation (direct, indented, multi-fence, or trailing after last item)
        if (MEMORY_FENCE_OPEN.test(nextLine)) {
          const nested = consumeMemoryFence(lines, lineOffsets, k)
          if (nested) {
            item.blocks.push(nested.block)
            i = nested.nextIndex
            continue
          }
        }
        // Indented continuation line of the same item
        if (k === i && nextIndent >= baseIndent + 2 && !MEMORY_UL_ITEM.test(nextLine) && !MEMORY_OL_ITEM.test(nextLine)) {
          const trimStart = nextLine.length - nextLine.trimStart().length
          item.lines.push({ text: nextLine.trim(), offset: (lineOffsets ? lineOffsets[i] : 0) + trimStart })
          i++
          continue
        }
        break
      }
      items.push(item)
      let next = i
      while (next < lines.length && !lines[next].trim()) next++
      if (next < lines.length && leadingSpaces(lines[next]) === baseIndent && itemRe.test(lines[next])) {
        i = next
        continue
      }
      break
    }
    return {
      block: ordered ? { type: 'ol', start, items } : { type: 'ul', items },
      nextIndex: i,
    }
  }
  function parseMemoryBlocks(lines, lineOffsets = computeLineOffsets(lines)) {
    const blocks = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      const fence = consumeMemoryFence(lines, lineOffsets, i)
      if (fence) {
        blocks.push(fence.block)
        i = fence.nextIndex
        continue
      }
      if (MEMORY_UL_ITEM.test(line) || MEMORY_OL_ITEM.test(line)) {
        const list = parseMemoryList(lines, lineOffsets, i, leadingSpaces(line), 0)
        if (list) {
          blocks.push(list.block)
          i = list.nextIndex
          continue
        }
      }
      const para = []
      while (i < lines.length && lines[i].trim() && !MEMORY_FENCE_OPEN.test(lines[i]) && !MEMORY_UL_ITEM.test(lines[i]) && !MEMORY_OL_ITEM.test(lines[i])) {
        para.push({ text: lines[i], offset: lineOffsets[i] })
        i++
      }
      if (para.length) blocks.push({ type: 'p', lines: para })
    }
    return blocks
  }
  function parseMemorySections(text) {
    const rawLines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
    const preambleLines = []
    const sections = []
    let current = null
    let activeFence = null
    let maxSectionRank = -1
    for (const line of rawLines) {
      if (activeFence) {
        ;(current ? current.lines : preambleLines).push(line)
        if (memoryFenceClose(line, activeFence)) activeFence = null
        continue
      }
      const openMatch = line.match(MEMORY_FENCE_OPEN)
      if (openMatch) {
        activeFence = openMatch[2]
        ;(current ? current.lines : preambleLines).push(line)
        continue
      }
      const headMatch = line.match(MEMORY_SECTION_HEAD)
      if (headMatch && MEMORY_SECTION_ORDER[headMatch[1]] > maxSectionRank) {
        maxSectionRank = MEMORY_SECTION_ORDER[headMatch[1]]
        const rest = headMatch[2].trim()
        current = { key: headMatch[1], lines: rest ? [rest] : [] }
        sections.push(current)
        continue
      }
      ;(current ? current.lines : preambleLines).push(line)
    }
    return {
      preambleRaw: preambleLines.join('\n'),
      preamble: parseMemoryBlocks(preambleLines),
      sections: sections.map(section => ({
        key: section.key,
        // Preserve raw untrimmed lines so leading-indented fences retain their fence indent for block diff.
        raw: section.lines.join('\n'),
        blocks: parseMemoryBlocks(section.lines),
      })),
    }
  }
  function MemoryCodeBlock({ lang, code, lineCount, diffNodes }) {
    const [expanded, setExpanded] = useState(false)
    const [copied, setCopied] = useState(false)
    const copyTimer = useRef(null)
    const alive = useRef(true)
    useEffect(() => {
      alive.current = true
      return () => {
        alive.current = false
        if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null }
      }
    }, [])
    const isLong = lineCount > 5
    const folded = isLong && !expanded
    const copy = async event => {
      event?.stopPropagation?.()
      try {
        await navigator.clipboard.writeText(code)
        if (!alive.current) return
        setCopied(true)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null
          if (alive.current) setCopied(false)
        }, 1600)
      } catch {}
    }
    return h('div', { className: 'kode-mem-codeblock', 'data-folded': folded ? 'true' : 'false' },
      h('div', { className: 'kode-mem-codeblock-head' },
        h('span', { className: 'kode-mem-codeblock-meta' },
          h(MemoryText, { value: lang }), ' · ', kodeT('{n} 行', { n: lineCount })),
        h('button', { type: 'button', className: 'kode-mem-codeblock-btn', onClick: copy },
          copied ? kodeT('已复制') : kodeT('复制代码'))),
      h('pre', null, h('code', null, ...(diffNodes ?? [h(MemoryText, { key: 'c', value: code })]))),
      isLong && h('button', {
        type: 'button',
        className: 'kode-mem-codeblock-foldbar',
        'aria-expanded': expanded,
        onClick: () => setExpanded(value => !value),
      }, expanded ? kodeT('收起代码块') : kodeT('展开全部 {n} 行代码', { n: lineCount })))
  }
  function renderMemoryLinesInline(lines, opts, keyPrefix) {
    const out = []
    for (let i = 0; i < lines.length; i++) {
      const entry = typeof lines[i] === 'string' ? { text: lines[i], offset: 0 } : lines[i]
      if (i > 0) out.push(h('br', { key: `${keyPrefix}br${i}` }))
      out.push(h(React.Fragment, { key: `${keyPrefix}ln${i}` }, ...memoryInline(entry.text, opts)))
    }
    return out
  }
  function renderMemoryLinesWithDiff(lines, offsetRuns, mark, opts, keyPrefix) {
    const out = []
    for (let i = 0; i < lines.length; i++) {
      const entry = lines[i]
      if (i > 0) out.push(h('br', { key: `${keyPrefix}br${i}` }))
      const ast = parseMemoryInlineAst(entry.text, entry.offset, 0)
      out.push(h(React.Fragment, { key: `${keyPrefix}ln${i}` },
        ...renderInlineAstWithDiff(ast, offsetRuns, mark, opts, `${keyPrefix}d${i}`, false)))
    }
    return out
  }
  function renderMemoryBlocks(blocks, opts, keyPrefix = 'b') {
    return blocks.map((block, index) => {
      const key = `${keyPrefix}-${index}`
      if (block.type === 'code') {
        return h(MemoryCodeBlock, { key, lang: block.lang, code: block.code, lineCount: block.lineCount })
      }
      if (block.type === 'ul' || block.type === 'ol') {
        const listProps = block.type === 'ol' && block.start !== 1 ? { key, start: block.start } : { key }
        return h(block.type, listProps, ...block.items.map((item, itemIdx) =>
          h('li', { key: `${key}-i${itemIdx}` },
            ...renderMemoryLinesInline(item.lines, opts, `${key}-i${itemIdx}-`),
            ...(item.blocks.length ? renderMemoryBlocks(item.blocks, opts, `${key}-i${itemIdx}-sub`) : []))))
      }
      return h('p', { key }, ...renderMemoryLinesInline(block.lines, opts, `${key}-p`))
    })
  }
  function renderMemoryBlocksWithDiff(blocks, offsetRuns, mark, opts, keyPrefix = 'bd') {
    return blocks.map((block, index) => {
      const key = `${keyPrefix}-${index}`
      if (block.type === 'code') {
        const diffNodes = []
        const entries = block.codeEntries ?? []
        for (let lineIdx = 0; lineIdx < entries.length; lineIdx++) {
          if (lineIdx > 0) diffNodes.push(h(MemoryText, { key: `${key}-nl${lineIdx}`, value: '\n' }))
          diffNodes.push(...sliceTextWithDiffRuns(entries[lineIdx].text, entries[lineIdx].offset, offsetRuns, mark, `${key}-cl${lineIdx}`, false))
        }
        return h(MemoryCodeBlock, { key, lang: block.lang, code: block.code, lineCount: block.lineCount, diffNodes })
      }
      if (block.type === 'ul' || block.type === 'ol') {
        const listProps = block.type === 'ol' && block.start !== 1 ? { key, start: block.start } : { key }
        return h(block.type, listProps, ...block.items.map((item, itemIdx) =>
          h('li', { key: `${key}-i${itemIdx}` },
            ...renderMemoryLinesWithDiff(item.lines, offsetRuns, mark, opts, `${key}-i${itemIdx}-`),
            ...(item.blocks.length ? renderMemoryBlocksWithDiff(item.blocks, offsetRuns, mark, opts, `${key}-i${itemIdx}-sub`) : []))))
      }
      return h('p', { key }, ...renderMemoryLinesWithDiff(block.lines, offsetRuns, mark, opts, `${key}-p`))
    })
  }
  function renderMemoryStructuredContent(text, opts) {
    const parsed = parseMemorySections(text)
    if (!parsed.sections.length) {
      return renderMemoryBlocks(parsed.preamble, opts, 'md')
    }
    const nodes = []
    if (parsed.preamble.length) {
      nodes.push(h('div', { key: 'preamble', className: 'kode-mem-md-preamble' },
        ...renderMemoryBlocks(parsed.preamble, opts, 'pre')))
    }
    nodes.push(h('div', { key: 'sections', className: 'kode-mem-sections', role: 'list' },
      ...parsed.sections.map((section, idx) =>
        h('div', { key: `${section.key}-${idx}`, className: 'kode-mem-section-row', 'data-section': section.key, role: 'listitem' },
          h('div', { className: 'kode-mem-section-rail' },
            h('span', { className: 'kode-mem-section-pill', 'data-key': section.key }, section.key)),
          h('div', { className: 'kode-mem-section-content' },
            ...renderMemoryBlocks(section.blocks, opts, `sec-${idx}`))))))
    return nodes
  }
  function MemorySupersedesDiff({ oldText, newText, supersedesId, diffMode, onDiffModeChange, onRefClick, refMap }) {
    const opts = { onRefClick, refMap }
    const oldParsed = parseMemorySections(oldText)
    const newParsed = parseMemorySections(newText)
    const computeDiff = typeof memoryDiff === 'function'
      ? memoryDiff
      : (a, b) => ({ before: [{ type: 'del', text: String(a ?? '') }], after: [{ type: 'ins', text: String(b ?? '') }] })
    const renderBlockDiffSide = (raw, runs, mark, prefix) => {
      const normalized = String(raw ?? '').replace(/\r\n?/g, '\n')
      const lines = normalized.split('\n')
      const blocks = parseMemoryBlocks(lines, computeLineOffsets(lines))
      const { runs: offsetRuns } = annotateDiffRuns(runs)
      return renderMemoryBlocksWithDiff(blocks, offsetRuns, mark, opts, prefix)
    }
    const useStructured = oldParsed.sections.length > 0 && newParsed.sections.length > 0 && !oldParsed.preamble.length && !newParsed.preamble.length
    let oldContent, newContent
    if (useStructured) {
      const oldMap = new Map()
      const newMap = new Map()
      const order = []
      for (const s of oldParsed.sections) {
        if (!order.includes(s.key)) order.push(s.key)
        oldMap.set(s.key, (oldMap.has(s.key) ? oldMap.get(s.key) + '\n' : '') + s.raw)
      }
      for (const s of newParsed.sections) {
        if (!order.includes(s.key)) order.push(s.key)
        newMap.set(s.key, (newMap.has(s.key) ? newMap.get(s.key) + '\n' : '') + s.raw)
      }
      const oldRows = [], newRows = []
      for (const key of order) {
        const a = oldMap.get(key) ?? ''
        const b = newMap.get(key) ?? ''
        const diff = computeDiff(a, b)
        if (a.trim()) {
          oldRows.push(h('div', { key, className: 'kode-mem-section-row', 'data-section': key, role: 'listitem' },
            h('div', { className: 'kode-mem-section-rail' },
              h('span', { className: 'kode-mem-section-pill', 'data-key': key }, key)),
            h('div', { className: 'kode-mem-section-content' },
              ...renderBlockDiffSide(a, diff.before, 'del', `old-${key}`))))
        }
        if (b.trim()) {
          newRows.push(h('div', { key, className: 'kode-mem-section-row', 'data-section': key, role: 'listitem' },
            h('div', { className: 'kode-mem-section-rail' },
              h('span', { className: 'kode-mem-section-pill', 'data-key': key }, key)),
            h('div', { className: 'kode-mem-section-content' },
              ...renderBlockDiffSide(b, diff.after, 'ins', `new-${key}`))))
        }
      }
      oldContent = [h('div', { key: 'old-sec', className: 'kode-mem-sections', role: 'list' }, ...oldRows)]
      newContent = [h('div', { key: 'new-sec', className: 'kode-mem-sections', role: 'list' }, ...newRows)]
    } else {
      const aNorm = String(oldText ?? '').replace(/\r\n?/g, '\n')
      const bNorm = String(newText ?? '').replace(/\r\n?/g, '\n')
      const diff = computeDiff(aNorm, bNorm)
      oldContent = renderBlockDiffSide(aNorm, diff.before, 'del', 'old-raw')
      newContent = renderBlockDiffSide(bNorm, diff.after, 'ins', 'new-raw')
    }
    return h('div', { className: 'kode-memory-diff-wrap' },
      h('div', { className: 'kode-memory-diff-bar' },
        h('span', { className: 'kode-memory-diff-bar-title' },
          kodeT('将替代旧记忆'), ' ',
          supersedesId && h(MemoryIdChip, { id: supersedesId })),
        h('div', { className: 'kode-memory-diff-switch', role: 'group', 'aria-label': kodeT('对比视图') },
          h('button', { type: 'button', 'aria-pressed': diffMode === 'split', onClick: () => onDiffModeChange('split') }, kodeT('并排对比')),
          h('button', { type: 'button', 'aria-pressed': diffMode === 'unified', onClick: () => onDiffModeChange('unified') }, kodeT('统一视图')))),
      h('div', { className: 'kode-memory-diff-pair', 'data-mode': diffMode },
        h('div', { className: 'kode-memory-diff-box is-old' },
          h('div', { className: 'kode-memory-diff-label' },
            h('span', null, '旧记忆将被替代'),
            supersedesId && h('span', { className: 'kode-memory-diff-sub' }, h(MemoryText, { value: memoryRefShortId(supersedesId) }))),
          h('div', { className: 'kode-memory-body kode-mem-md-body kode-memory-diff-body' }, ...oldContent)),
        h('div', { className: 'kode-memory-diff-box is-new' },
          h('div', { className: 'kode-memory-diff-label' },
            h('span', null, '拟替换为新规则'),
            h('span', { className: 'kode-memory-diff-sub' }, kodeT('本次提议'))),
          h('div', { className: 'kode-memory-body kode-mem-md-body kode-memory-diff-body' }, ...newContent))))
  }
  function MemoryPendingMoreMenu({ id, open, disabled, onToggle, onClose, onBlacklist }) {
    const anchor = useRef(null)
    const trigger = useRef(null)
    const menuRef = useRef(null)
    const copyTimer = useRef(null)
    const alive = useRef(true)
    const onCloseRef = useRef(onClose)
    onCloseRef.current = onClose
    const [copied, setCopied] = useState(false)
    useEffect(() => {
      alive.current = true
      return () => {
        alive.current = false
        if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null }
      }
    }, [])
    // Focus first item only when the menu opens; parent re-renders with a new onClose must not steal focus.
    useEffect(() => {
      if (!open) return
      const items = Array.from(menuRef.current?.querySelectorAll?.('[role="menuitem"]:not(:disabled)') ?? [])
      items[0]?.focus?.()
    }, [open])
    useEffect(() => {
      if (!open) return
      const getItems = () => Array.from(menuRef.current?.querySelectorAll?.('[role="menuitem"]:not(:disabled)') ?? [])
      const onPointerDown = event => { if (!anchor.current?.contains?.(event.target)) onCloseRef.current?.() }
      const onKeyDown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onCloseRef.current?.()
          trigger.current?.focus?.()
          return
        }
        if (event.key === 'Tab') {
          onCloseRef.current?.()
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const currentItems = getItems()
        if (!currentItems.length) return
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const inMenu = Boolean(active && (menuRef.current?.contains?.(active) || currentItems.includes(active)))
        if (!inMenu) return
        event.preventDefault?.()
        const idx = currentItems.indexOf(active)
        if (event.key === 'Home') currentItems[0]?.focus?.()
        else if (event.key === 'End') currentItems[currentItems.length - 1]?.focus?.()
        else if (event.key === 'ArrowDown') currentItems[idx === -1 ? 0 : (idx + 1) % currentItems.length]?.focus?.()
        else if (event.key === 'ArrowUp') currentItems[idx === -1 ? currentItems.length - 1 : (idx - 1 + currentItems.length) % currentItems.length]?.focus?.()
      }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown, true)
      }
    }, [open])
    const copyId = async () => {
      try {
        await navigator.clipboard.writeText(id)
        if (!alive.current) return
        setCopied(true)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null
          if (alive.current) setCopied(false)
        }, 1400)
      } catch {}
      if (alive.current) onCloseRef.current?.()
    }
    const menuId = `kode-mem-more-${id}`
    return h('span', { className: 'kode-memory-more-wrap', ref: anchor, 'data-open': open ? 'true' : undefined },
      h(Button, {
        type: 'button',
        variant: 'ghost',
        size: 'sm',
        className: 'kode-memory-more-trigger',
        ref: trigger,
        disabled,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-controls': menuId,
        'aria-label': kodeT('更多操作'),
        title: kodeT('更多操作'),
        onClick: event => { event?.stopPropagation?.(); onToggle() },
      }, '⋯'),
      open && h('div', { id: menuId, ref: menuRef, className: 'kode-memory-more-menu', role: 'menu', 'aria-label': kodeT('更多操作') },
        h('button', { type: 'button', role: 'menuitem', onClick: copyId },
          copied ? kodeT('已复制') : kodeT('复制完整 ID')),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'is-danger',
          disabled,
          onClick: () => { onCloseRef.current?.(); onBlacklist() },
        }, kodeT('拉黑（扣 2.0 能量）'))))
  }
  function MemoryRefPreview({ preview, host, onClose, onOpenFact }) {
    const dialogRef = useRef(null)
    const closeBtnRef = useRef(null)
    const onCloseRef = useRef(onClose)
    onCloseRef.current = onClose
    const openerRef = useRef(preview?.opener ?? null)
    openerRef.current = preview?.opener ?? null
    const isOpen = Boolean(preview)
    const previewId = preview?.id ?? null
    const closeAndRestore = () => {
      const opener = openerRef.current
      onCloseRef.current?.()
      opener?.focus?.()
    }
    // Focus close button only when opening a preview or switching to another referenced ID.
    useEffect(() => {
      if (!previewId) return
      closeBtnRef.current?.focus?.()
    }, [previewId])
    useEffect(() => {
      if (!isOpen) return
      const onPointerDown = event => {
        if (!dialogRef.current?.contains?.(event.target) && !event.target?.closest?.('.kode-mem-ref-chip')) onCloseRef.current?.()
      }
      const onKeyDown = event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        const opener = openerRef.current
        onCloseRef.current?.()
        opener?.focus?.()
      }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown, true)
      }
    }, [isOpen])
    if (!preview) return null
    const fact = preview.fact
    return h('div', {
      ref: dialogRef,
      className: 'kode-memory-ref-preview',
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': kodeT('引用记忆预览'),
    },
      h('div', { className: 'kode-memory-ref-preview-head' },
        h('span', { className: 'kode-memory-ref-preview-kicker' }, kodeT('引用记忆预览')),
        h(MemoryIdChip, { id: preview.id }),
        h('button', {
          ref: closeBtnRef,
          type: 'button',
          className: 'kode-memory-ref-preview-close',
          'aria-label': kodeT('关闭预览'),
          onClick: closeAndRestore,
        }, '×')),
      preview.status === 'loading' && h('p', { className: 'kode-memory-ref-preview-state' }, kodeT('正在加载关联记忆…')),
      (preview.status === 'missing' || preview.status === 'error') && h('p', { className: 'kode-memory-ref-preview-state' },
        preview.error || kodeT('未找到对应记忆，或当前无权限查看该条目。')),
      preview.status === 'ready' && fact && h('div', { className: 'kode-memory-ref-preview-body' },
        h('div', { className: 'kode-memory-ref-preview-meta' },
          fact.kind && h('span', { className: 'kode-agent-tag kode-memory-kind-pill', 'data-kind': fact.kind }, MEMORY_KIND_LABELS[fact.kind] ?? fact.kind),
          h(MemorySubject, { subject: fact.subject?.type === 'bot' ? fact.subject : fact.scope_subject, scope: fact.scope, host, badge: true })),
        (fact.title || memoryLead(fact.body || fact.snippet)) && h('strong', { className: 'kode-memory-ref-preview-title' },
          h(MemoryText, { value: shortMemoryTitle(fact.title || memoryLead(fact.body || fact.snippet)) })),
        h('div', { className: 'kode-memory-body kode-mem-md-body is-preview' },
          ...renderMemoryStructuredContent(fact.body || fact.snippet || '', {})),
        !preview.isPending && typeof onOpenFact === 'function' && h('div', { className: 'kode-memory-ref-preview-foot' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => onOpenFact(fact.id) }, kodeT('在已入库中查看')))))
  }
  // Only a named partner or project is worth an author row; the shared identity reads as a label.
  const memoryNamedAuthor = subject => subject?.type === 'bot' || (!!subject?.project_name && subject.project_name !== 'shared')
  // A multi-line entry without a title is named by the opening of its text rather than by an opaque
  // ID; a single-paragraph entry already reads as its own heading.
  function shortMemoryTitle(value) {
    const title = [...String(value).replace(/\s+/g, ' ').trim()]
    const prefix = title.slice(0, 48).join('')
    if (title.length <= 48) return prefix
    const link = prefix.lastIndexOf('[[')
    return (link > prefix.lastIndexOf(']]') ? prefix.slice(0, link) : prefix).trimEnd()
  }
  function memoryLead(text) {
    const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    if (lines.length < 2) return ''
    return shortMemoryTitle(lines[0])
  }
  // Long opaque IDs are shown shortened and copy in full on click.
  function MemoryIdChip({ id }) {
    const [copied, setCopied] = useState(false)
    const copyTimer = useRef(null)
    const alive = useRef(true)
    useEffect(() => {
      alive.current = true
      return () => {
        alive.current = false
        if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null }
      }
    }, [])
    const copy = async event => {
      event.stopPropagation()
      try {
        await navigator.clipboard.writeText(id)
        if (!alive.current) return
        setCopied(true)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null
          if (alive.current) setCopied(false)
        }, 1600)
      } catch {}
    }
    return h('button', { type: 'button', className: 'kode-memory-id', 'data-copied': copied || undefined,
        title: kodeT('点击复制完整 ID：{id}', { id }), onClick: copy }, copied ? kodeT('已复制') : memoryShortId(id))
  }
  function MemoryBody({ text, nodes, clamp, onRefClick, refMap }) {
    const [expanded, setExpanded] = useState(false)
    const raw = String(text ?? '')
    const lines = raw.split('\n')
    const hasFence = /(?:^|\n)\s*(?:`{3,}|~{3,})/.test(raw)
    const sectionCount = (raw.match(/(?:^|\n)\*\*(?:Rule|Why|How):\*\*/g) ?? []).length
    const isLong = raw.length > 260 || lines.length > 6 || hasFence || sectionCount >= 3
    // Always render the complete safe Markdown tree first, then fold visually with a fade mask
    // so unfolding never breaks unclosed syntax.
    const folded = Boolean(clamp && !expanded && isLong)
    return h(React.Fragment, null,
      nodes
        ? h('pre', { className: 'kode-memory-body is-diff-nodes', 'data-clamped': folded || undefined }, ...nodes)
        : h('div', { className: 'kode-memory-body kode-mem-md-body', 'data-clamped': folded || undefined },
            ...renderMemoryStructuredContent(raw, { onRefClick, refMap })),
      (folded || (clamp && expanded && isLong)) && h(Button, { type: 'button', variant: 'ghost', size: 'sm', className: 'kode-memory-expand',
        'aria-expanded': expanded, onClick: () => setExpanded(!expanded) }, expanded ? kodeT('收起') : kodeT('展开全文')))
  }

  function MemorySubject({ subject, scope, host, badge = false }) {
    const label = memorySubjectLabel(subject, scope)
    const isAutoDigest = subject?.type === 'auto_digest' || scope === 'auto_digest' || scope?.startsWith?.('auto_digest:')
    const icon = isAutoDigest
      ? h('span', { className: 'kode-memory-subject-icon is-digest', 'aria-hidden': true },
          typeof IconSparkleRegular !== 'undefined' ? h(IconSparkleRegular, { size: 12 }) : '✦')
      : (subject?.type === 'bot' && h(AgentAvatar, {
          profile: botProfile({ id: subject.bot_id, name: subject.bot_name, avatar: subject.bot_avatar, agent_type: subject.bot_agent_type }),
          host, size: 20, preview: true,
        }))
    return h('span', { className: badge ? 'kode-agent-tag kode-memory-scope' : 'kode-memory-energy-author', title: label },
      icon,
      h('span', { className: 'kode-memory-subject-name' }, label))
  }

  function memorySections(items, render, host) {
    const groups = new Map()
    for (const item of items) {
      const isAutoDigest = item.subject?.type === 'auto_digest' || item.author === 'auto_digest' || item.author?.startsWith?.('auto_digest:')
      const subject = isAutoDigest ? { type: 'auto_digest' } : item.subject
      const key = isAutoDigest ? 'auto_digest'
        : subject?.type === 'bot' ? `bot:${subject.bot_id}`
        : subject?.project_name ? `project:${subject.project_name}` : item.scope
      if (!groups.has(key)) groups.set(key, { subject: isAutoDigest || subject?.type === 'bot' || subject?.project_name ? subject : item.scope_subject, items: [] })
      groups.get(key).items.push(item)
    }
    return [...groups].flatMap(([scope, group]) => [
      h('li', { key: `group-${scope}`, className: 'kode-memory-group' },
        h(MemorySubject, { subject: group.subject, scope, host })),
      ...group.items.map(render),
    ])
  }

  async function memoryCall(query = '', body = null, host = 'local') {
    const response = await fetchHost(
      `/api/kode/memory${query}`,
      body
        ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : { credentials: 'same-origin', cache: 'no-store' },
      host,
    )
    const value = await parseHostJson(response)
    if (!response.ok) throw Object.assign(new Error(value.error ?? kodeT('共享记忆暂不可用')), { code: value.code, detail: value.detail, status: response.status })
    return value
  }
  // Host and backend failures reach the page as plain text. Known codes and backend messages map to
  // dictionary rows; anything else is shown as the host sent it.
  const MEMORY_ERRORS = {
    KODE_SERVICE_UPDATE_REQUIRED: '所选主机的 Kode 服务版本较旧，需要更新并重启以支持共享记忆审批。',
    KODE_MEMORY_OWNER_REQUIRED: '需要主机所有者权限才能管理共享记忆。',
    KODE_MEMORY_METHOD: '不支持该请求方法。',
    KODE_MEMORY_UNKNOWN_VIEW: '未知的记忆视图。',
    KODE_MEMORY_BAD_JSON: '请求内容不是有效的 JSON。',
    KODE_MEMORY_INVALID_ID: '记忆 ID 无效。',
    KODE_MEMORY_INVALID_INDEX: '记忆索引路径无效，需要指向 backend 的 MEMORY.md 文件。',
    KODE_MEMORY_MISSING_VERDICT: '缺少审核结论。',
    KODE_MEMORY_UNKNOWN_ACTION: '不支持的记忆操作，请更新主机上的 Kode 后重试。',
    KODE_MEMORY_TOO_LARGE: '请求内容过大。',
    'inactive fact': '这条记忆已失效或已被废弃，请刷新后重试。',
    'an observation is evicted with feedback, not reverted': '观察池中的记忆通过使用反馈转正或淘汰，不能撤销。',
  }
  function memoryErrorText(error) {
    const detail = error.detail ?? /^kode backend \(\d+\): (.+)$/.exec(error.message ?? '')?.[1]
    const key = MEMORY_ERRORS[error.code] ?? MEMORY_ERRORS[detail]
    return key ? kodeT(key) : error.message
  }
  let memorySnapshot = { data: null, error: '', recoveryNeeded: false, loaded: false }, memoryPendingReq
  const memoryListeners = new Set()
  const memoryStore = { subscribe: fn => { memoryListeners.add(fn); return () => memoryListeners.delete(fn) }, getSnapshot: () => memorySnapshot }
  function publishMemory(next) { memorySnapshot = next; for (const listener of memoryListeners) listener() }
  async function refreshMemory(host = 'local') {
    if (host === 'local' && memoryPendingReq) return memoryPendingReq
    const req = memoryCall('', null, host).then(
      data => {
        if (host === 'local') publishMemory({ data, error: '', recoveryNeeded: false, loaded: true })
        return data
      },
      error => {
        if (host === 'local') publishMemory({ ...memorySnapshot, error: memoryErrorText(error), recoveryNeeded: error.code === 'KODE_SERVICE_UPDATE_REQUIRED', loaded: true })
        throw error
      },
    )
    if (host === 'local') {
      memoryPendingReq = req.catch(() => null).finally(() => { memoryPendingReq = undefined })
      return memoryPendingReq
    }
    return req
  }
  let memoryWatching = false, memoryFocusAt = 0
  function followMemoryFreshness() {
    if (memoryWatching) return
    memoryWatching = true
    const reread = () => {
      if (document.hidden || Date.now() - memoryFocusAt < 5000) return
      memoryFocusAt = Date.now()
      void refreshMemory('local')
    }
    window.addEventListener?.('focus', reread)
    document.addEventListener?.('visibilitychange', reread)
  }
  function useMemorySummary(active = true) {
    const snapshot = useSyncExternalStore(memoryStore.subscribe, memoryStore.getSnapshot)
    useEffect(() => {
      if (!active) return
      followMemoryFreshness()
      void refreshMemory('local')
      const timer = setInterval(() => { if (!document.hidden) void refreshMemory('local') }, 15000)
      return () => clearInterval(timer)
    }, [active])
    return snapshot
  }
  // Lucide Brain / Bookmark-like glyph rendered at sidebar native icon size.
  const memoryIcon = size => navIcon(size,
    h('path', { d: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' }),
    h('path', { d: 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' }),
    h('path', { d: 'M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4' }),
  )
  function MemoryNavIcon({ size = sidebarIconSize } = {}) { return memoryIcon(size) }
  function MemoryPendingBadge() {
    const { data } = useMemorySummary()
    const count = data?.stats?.pending ?? data?.pending?.length ?? 0
    if (!count) return null
    return h('span', { className: 'kode-bot-badge kode-memory-badge', 'aria-label': kodeT('{n} 条待审批记忆', { n: count }), title: kodeT('{n} 条待审批记忆', { n: count }) }, count > 99 ? '99+' : String(count))
  }
  // Times follow the interface language: the DSH locale names it on every snapshot.
  function formatMemoryTime(iso) {
    if (!iso) return ''
    try {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso)
      const locale = typeof kodeLocaleRuntime === 'undefined' ? undefined : kodeLocaleRuntime?.getSnapshot().active || undefined
      return date.toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    } catch { return String(iso) }
  }
  // Two card-shaped slots with the real card frame and inert action buttons, instead of a false empty state.
  // The metadata row follows the real one ("作者 · 能量 15.0/15 · 置信度 0.80 · 创建于 11-30 10:00"), so cards keep their height.
  // `count` comes from the stats the same host already reported, so the placeholder stands at the height the list will take.
  function MemoryCardsPlaceholder({ label, actions, metaWidth, count = 2 }) {
    const multiple = actions.length > 1
    const rows = count > 0 ? Array.from({ length: Math.min(count, 4) }, (_, i) => i) : []
    return h('div', { className: 'kode-skeleton', 'aria-busy': true },
      h(LoadingStatus, { label }),
      h('div', { className: 'kode-memory-list-frame', 'aria-hidden': true },
        h('ul', { className: 'kode-agent-rows kode-memory-grid' }, ...rows.map(index => h('li', { key: index, className: 'kode-agent-row kode-memory-card' },
          h('div', { className: 'kode-memory-card-head' },
            multiple && h('input', { type: 'checkbox', disabled: true, tabIndex: -1 }),
            h('span', { className: 'kode-agent-tag kode-memory-scope' }, h(SkeletonBar, { width: '3.2em' })),
            h('span', { className: 'kode-agent-tag kode-memory-kind-pill' }, h(SkeletonBar, { width: '2.2em' })),
            h('span', { className: 'kode-memory-meta' }, h(SkeletonBar, { width: metaWidth }))),
          h('strong', { className: 'kode-memory-title' }, h(SkeletonBar, { width: index % 2 ? '68%' : '82%' })),
          // Most entries are one or two sentences with a tag line; size to that common card.
          h('pre', { className: 'kode-memory-body' }, h(SkeletonBar, { width: index % 2 ? '64%' : '86%' })),
          h('div', { className: 'kode-memory-card-footer' },
            h('div', { className: 'kode-memory-tags' }, h('span', { className: 'kode-agent-tag kode-memory-tag' }, h(SkeletonBar, { width: '3.5em' }))),
            h('div', { className: 'kode-memory-actions' }, ...actions.map(text => h(Button, { key: text, type: 'button', size: 'sm', variant: text === '批准' ? 'primary' : 'outline', disabled: true, tabIndex: -1 }, text)))))))))
  }
  const MEMORY_HOST_PICKER_HINT = 'kode.memory.host-picker:v1'
  function memoryHostPickerHint() { try { return localStorage.getItem(MEMORY_HOST_PICKER_HINT) === '1' } catch { return false } }
  function rememberMemoryHostPicker(shown) { try { localStorage.setItem(MEMORY_HOST_PICKER_HINT, shown ? '1' : '0') } catch {} }
  let pendingMemoryPageTarget = null
  function requestMemoryPageTarget(target) {
    if (!target || typeof target !== 'object') return
    pendingMemoryPageTarget = {
      ...(target.gitSettings ? { gitSettings: true } : {}),
      ...(typeof target.scope === 'string' ? { scope: target.scope } : {}),
      ...(target.tab === 'facts' || target.tab === 'pending' ? { tab: target.tab } : {}),
      ...(typeof target.host === 'string' ? { host: target.host } : {}),
    }
    if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('kode-memory-target'))
  }
  function consumeMemoryPageTarget() {
    const next = pendingMemoryPageTarget
    pendingMemoryPageTarget = null
    return next
  }
  function DigestSettings({ host = 'local', botId, variant = 'inline', disabled = false, memoryDisabled = false }) {
    const [config, setConfig] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [open, setOpen] = useState(false)
    const readStore = typeof useSyncExternalStore === 'function' ? useSyncExternalStore : (_subscribe, get) => get()
    readStore(subscribeKodeLocaleRuntime, getKodeLocaleRuntimeSnapshot, getKodeLocaleRuntimeSnapshot)
    const syncSnapshot = readStore(subscribeKodeLocaleSync, getKodeLocaleSyncSnapshot, getKodeLocaleSyncSnapshot)
    const rawActiveLocale = typeof kodeLocaleRuntime === 'undefined' ? undefined : (kodeLocaleRuntime?.getSnapshot?.()?.active || undefined)
    const activeLocale = typeof normalizeKodeLocale === 'function' && rawActiveLocale
      ? (normalizeKodeLocale(rawActiveLocale) || rawActiveLocale)
      : rawActiveLocale
    const [tracker] = useState({
      seq: 0,
      host,
      lastSeenLocale: activeLocale,
      switchedLocale: '',
      lastEffectKey: undefined,
    })
    if (tracker.host !== host) {
      tracker.host = host
      tracker.lastSeenLocale = activeLocale
      tracker.switchedLocale = ''
      tracker.lastEffectKey = undefined
    }
    if (host === 'local') {
      if (activeLocale !== tracker.lastSeenLocale) {
        tracker.lastSeenLocale = activeLocale
        tracker.switchedLocale = activeLocale || ''
      }
      if (tracker.switchedLocale && config?.kode_locale === tracker.switchedLocale) {
        tracker.switchedLocale = ''
      }
    }
    const localSyncRevision = host === 'local' ? (syncSnapshot?.revision ?? 0) : 0
    const localLocaleKey = host === 'local' ? (activeLocale ?? '') : ''
    useEffect(() => {
      const effectKey = `${host}|${localLocaleKey}|${localSyncRevision}`
      if (tracker.lastEffectKey === effectKey) return
      tracker.lastEffectKey = effectKey
      const seq = ++tracker.seq
      const targetHost = host
      let alive = true
      if (targetHost === 'local' && syncSnapshot && syncSnapshot.revision > 0 && syncSnapshot.synced === syncSnapshot.desired) {
        setConfig(prev => prev ? {
          ...prev,
          kode_locale: syncSnapshot.kode_locale,
          effective_content_locale: prev.content_language || syncSnapshot.effective_content_locale,
        } : prev)
      }
      memoryCall('?view=auto-digest', null, targetHost).then(value => {
        if (alive && tracker.host === targetHost && tracker.seq === seq && typeof value.enabled === 'boolean') {
          setConfig(value)
        }
      }, failure => {
        if (alive && tracker.host === targetHost && tracker.seq === seq) setError(memoryErrorText(failure))
      })
      return () => {
        alive = false
        if (tracker.lastEffectKey === effectKey) tracker.lastEffectKey = undefined
      }
    }, [host, localLocaleKey, localSyncRevision])
    async function save(patch) {
      const seq = ++tracker.seq
      setBusy(true)
      setError('')
      const merged = { ...config, ...patch }
      const payload = {}
      for (const field of ['enabled', 'on_child_report', 'backends', 'bot_overrides', 'max_daily_proposals', 'idle_minutes', 'content_language']) {
        if (merged[field] !== undefined) payload[field] = merged[field]
      }
      try {
        const next = await memoryCall('', { action: 'auto-digest', config: payload }, host)
        if (tracker.host === host && tracker.seq === seq) setConfig(next)
      }
      catch (failure) { if (tracker.host === host) setError(memoryErrorText(failure)) }
      finally { if (tracker.host === host) setBusy(false) }
    }
    const anchor = useRef(null)
    const trigger = useRef(null)
    useEffect(() => {
      if (!open) return
      const onPointerDown = event => { if (!anchor.current?.contains(event.target)) setOpen(false) }
      const onKeyDown = event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
      document.addEventListener('pointerdown', onPointerDown)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [open])
    const override = config?.bot_overrides?.[botId]
    const title = kodeT('自动总结记忆')
    const childLabel = kodeT('子会话汇报时立即总结')
    const childEnabled = config?.on_child_report !== false
    const inactive = busy || disabled || memoryDisabled
    const optionsInactive = inactive || !config?.enabled
    const summary = config && (config.enabled
      ? childEnabled ? kodeT('已开启 · 子会话 + 空闲 {n}m', { n: config.idle_minutes }) : kodeT('已开启 · 空闲 {n}m', { n: config.idle_minutes })
      : kodeT('已关闭'))
    if (botId) return h('div', { className: 'kode-integration-row kode-bot-memory-row' },
      h('span', { className: 'kode-bot-row-copy' },
        h('strong', null, title),
        h('span', { className: 'kode-config-note' }, kodeT('控制该伙伴是否按全局规则自动提议记忆。')),
        summary && h('span', { className: 'kode-config-note' }, kodeT('全局自动总结 · {status}', { status: summary })),
        error && (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: error })
          : h('span', { role: 'alert', className: 'kode-config-note' }, error))),
      h(BotSegmentedChoice, {
        label: title, options: BOT_MEMORY_MODES, disabled: inactive || !config,
        value: Array.isArray(override) ? override.length > 0 : override ?? null,
        onChange: value => {
          const bot_overrides = { ...config.bot_overrides }
          if (value === null) delete bot_overrides[botId]
          else bot_overrides[botId] = value
          void save({ bot_overrides })
        },
      }))
    const choices = (label, field, values, unit = '') => {
      const sortedValues = [...new Set([...values, config[field]])].sort((a, b) => a - b)
      if (typeof KodeSegmentedChoice === 'function') {
        return h(KodeSegmentedChoice, {
          id: `kode-digest-${field}-${host}`,
          label,
          size: 'sm',
          disabled: optionsInactive,
          className: 'kode-digest-choices-seg',
          value: config[field],
          options: sortedValues.map(value => ({ value, label: value + unit })),
          onChange: value => save({ [field]: value }),
        })
      }
      return h('div', { className: 'kode-segmented kode-digest-choices', role: 'group', 'aria-label': label },
        ...sortedValues.map(value =>
          h('button', { key: value, type: 'button', disabled: optionsInactive, 'aria-pressed': config[field] === value,
            onClick: () => save({ [field]: value }) }, value + unit)))
    }
    const formatLocaleName = tag => {
      if (typeof tag !== 'string' || !tag.trim()) return ''
      try {
        const label = new Intl.DisplayNames([tag], { type: 'language' }).of(tag)
        return typeof label === 'string' && label.trim() ? label : ''
      } catch {
        return ''
      }
    }
    const localPendingLocale = host === 'local'
      ? (!syncSnapshot?.unsupported && syncSnapshot?.desired && syncSnapshot.desired !== syncSnapshot.synced
          ? syncSnapshot.desired
          : (tracker.switchedLocale || ''))
      : ''
    const localSyncedAhead = host === 'local'
      && Boolean(syncSnapshot?.desired && syncSnapshot.synced === syncSnapshot.desired && syncSnapshot.kode_locale && config?.kode_locale !== syncSnapshot.kode_locale)
    const resolvedKodeLocale = localPendingLocale
      || (localSyncedAhead ? syncSnapshot.kode_locale : config?.kode_locale)
    const resolvedEffectiveLocale = config?.content_language
      || localPendingLocale
      || (localSyncedAhead ? (syncSnapshot.effective_content_locale || syncSnapshot.kode_locale) : config?.effective_content_locale)
    const followCandidates = config?.content_language
      ? [resolvedKodeLocale, activeLocale]
      : [resolvedEffectiveLocale, resolvedKodeLocale, activeLocale]
    const followLanguageName = followCandidates.map(formatLocaleName).find(Boolean) || ''
    const followOptionLabel = followLanguageName
      ? kodeT('跟随 Kode 语言（当前：{language}）', { language: followLanguageName })
      : kodeT('跟随 Kode 语言')
    const idleLabel = kodeT('对话空闲自动总结')
    const limitLabel = kodeT('滚动 24 小时配额')
    const triggerLabel = kodeT('触发时机')
    // One status line belongs to the switch, while the groups below own the knobs: a long
    // sentence in the pill (or a bare select next to it) is what made this block hard to read.
    const content = [
      h('div', { key: 'head', className: 'kode-digest-head' },
        h('span', { className: 'kode-digest-head-copy' },
          h('strong', null, title),
          summary && (typeof KodeTag === 'function'
            ? h(KodeTag, { tone: config.enabled ? 'success' : 'neutral', size: 'xs', className: 'kode-digest-head-status', 'data-enabled': config.enabled }, summary)
            : h('span', { className: 'kode-digest-head-status', 'data-enabled': config.enabled }, summary))),
        config ? h(FastSwitch, { label: title, checked: config.enabled, disabled: inactive, onChange: enabled => save({ enabled }) })
          : h('span', { className: 'kode-skeleton-control', 'data-control': 'switch', 'aria-hidden': true })),
      h('p', { key: 'description', className: 'kode-config-note kode-digest-description' }, kodeT('支持全部 Agent 后端。父会话在子会话汇报，或空闲、压缩、关闭时提炼可复用经验，送入待审批队列；低信号内容自动跳过。')),
      error && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { key: 'error', tone: 'error', text: error })
        : h('p', { key: 'error', role: 'alert' }, error)),
      config ? h(React.Fragment, { key: 'settings' },
        h('section', { className: 'kode-digest-group', 'aria-label': triggerLabel },
          h('h4', null, triggerLabel),
          h('div', { className: 'kode-digest-row' },
            h('div', { className: 'kode-digest-row-copy' }, h('span', null, childLabel),
              h('p', { className: 'kode-config-note' }, kodeT('收到子会话完成、受阻或任务板汇报后，读取其排障轨迹提炼经验并在会话内提示'))),
            h(FastSwitch, { label: childLabel, checked: childEnabled, disabled: optionsInactive, onChange: on_child_report => save({ on_child_report }) })),
          h('div', { className: 'kode-digest-row' },
            h('span', { className: 'kode-digest-row-copy' }, idleLabel), choices(idleLabel, 'idle_minutes', [5, 10, 15, 30], 'm'))),
        h('section', { className: 'kode-digest-group', 'aria-label': limitLabel },
          h('h4', null, limitLabel),
          h('div', { className: 'kode-digest-row' }, h('span', { className: 'kode-digest-row-copy' }, kodeT('每日提议上限')),
            h(KodeSelect, {
              label: limitLabel,
              showLabel: false,
              variant: 'pill',
              size: 'sm',
              align: 'end',
              maxVisibleRows: 8,
              triggerClassName: 'kode-digest-select',
              value: config.max_daily_proposals,
              disabled: optionsInactive,
              options: Array.from({ length: 50 }, (_, index) => ({ value: index + 1, label: String(index + 1) })),
              onChange: next => save({ max_daily_proposals: Number(next) }),
            })),
          h('p', { className: 'kode-config-note' }, kodeT('审批通过会释放配额，拒绝冷却单独计算。'))))
        : h('div', { key: 'loading', className: 'kode-digest-loading', 'aria-busy': true },
          h(SkeletonBar, { width: '70%' }), h(SkeletonBar, { width: '45%' })),
      config && h('div', { key: 'language', className: 'kode-digest-row kode-digest-language' },
        h('span', { className: 'kode-digest-row-copy' }, kodeT('记忆内容语言')),
        h(KodeSelect, {
          label: kodeT('记忆内容语言'),
          showLabel: false,
          variant: 'pill',
          size: 'sm',
          align: 'end',
          triggerClassName: 'kode-digest-select',
          value: config.content_language ?? '',
          disabled: inactive,
          options: [
            { value: '', label: followOptionLabel },
            ...[...new Set(['en', 'zh-CN', 'ja', 'es', 'fr', 'de', 'ru', 'pt-BR', ...(config.content_language ? [config.content_language] : [])])]
              .map(locale => ({ value: locale, label: formatLocaleName(locale) || locale })),
          ],
          onChange: next => save({ content_language: next || null }),
        })),
    ]
    if (variant === 'inline') return h(React.Fragment, null,
      h('div', { className: 'kode-digest-inline', 'data-inactive': memoryDisabled || undefined }, ...content),
      memoryDisabled && h('p', { className: 'kode-config-note kode-digest-disabled-note' }, kodeT('开启共享记忆后生效')))
    return h('div', { className: 'kode-digest-anchor', ref: anchor },
      h('button', { type: 'button', className: 'kode-digest-trigger', ref: trigger, 'aria-expanded': open,
        'aria-controls': 'kode-digest-popover', onClick: () => setOpen(value => !value) },
        h('span', { className: 'kode-digest-dot', 'data-enabled': config?.enabled, 'aria-hidden': true }),
        kodeT('自动总结'), summary && h('span', { className: 'kode-digest-trigger-summary' }, summary),
        h(IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true })),
      open && h('div', { id: 'kode-digest-popover', className: 'kode-scope-popover kode-digest-popover', role: 'region', 'aria-label': title }, ...content))
  }
  // Module-level wrappers preserve method `this` on DSH's class-based LocaleRuntime
  // and keep stable identities across renders so useSyncExternalStore does not churn.
  const subscribeKodeLocaleRuntime = fn =>
    typeof kodeLocaleRuntime !== 'undefined' && typeof kodeLocaleRuntime?.subscribe === 'function'
      ? kodeLocaleRuntime.subscribe(fn)
      : () => {}
  const getKodeLocaleRuntimeSnapshot = () =>
    typeof kodeLocaleRuntime === 'undefined'
      ? 0
      : (kodeLocaleRuntime?.getSnapshot?.()?.revision ?? kodeLocaleRuntime?.getSnapshot?.()?.active ?? 0)
  const subscribeKodeLocaleSync = fn =>
    typeof kodeLocaleSyncStore !== 'undefined' && typeof kodeLocaleSyncStore?.subscribe === 'function'
      ? kodeLocaleSyncStore.subscribe(fn)
      : () => {}
  const getKodeLocaleSyncSnapshot = () =>
    typeof kodeLocaleSyncStore !== 'undefined' && typeof kodeLocaleSyncStore?.getSnapshot === 'function'
      ? kodeLocaleSyncStore.getSnapshot()
      : null

  function KodeMemoryPage({ slots, openSession }) {
    const { data: hostsData, loaded: hostsLoaded } = useProjectHosts()
    const initialTarget = useRef(undefined)
    if (initialTarget.current === undefined) initialTarget.current = consumeMemoryPageTarget()
    const initialHost = initialTarget.current?.host ?? transport?.current ?? 'local'
    const initialTab = initialTarget.current?.tab ?? (initialTarget.current?.scope ? 'facts' : 'pending')
    const initialScope = initialTarget.current?.scope ?? ''
    const [host, setHost] = useState(initialHost)
    const localSummary = useMemorySummary()
    // Remote and facts reads carry the host they answer for: switching hosts shows a placeholder,
    // never the previous host's rows, while a refresh of the same host keeps its rows in place.
    const [remote, setRemote] = useState({ host: null, value: null }), hostRef = useRef(host)
    hostRef.current = host
    const remoteData = remote.host === host ? remote.value : null
    const setRemoteData = (value, targetHost) => { if (targetHost === hostRef.current) setRemote({ host: targetHost, value }) }
    const [remoteError, setRemoteError] = useState('')
    const [remoteRecovery, setRemoteRecovery] = useState(false)
    const [tab, setTab] = useState(initialTab)
    // `id` names the entry a verify or deprecate just settled, so the audit view can fade it out.
    const [auditRefresh, setAuditRefresh] = useState({ n: 0, id: '' })
    const [gitRefresh, setGitRefresh] = useState(0)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState('')
    const [actionError, setActionError] = useState('')
    const [selectedIds, setSelectedIds] = useState(() => new Set())
    const [editingId, setEditingId] = useState(null)
    const [editDraft, setEditDraft] = useState({ title: '', scope: '', body: '', tags: '', confidence: '0.8' })
    const [reasonTarget, setReasonTarget] = useState(null) // { id, kind: 'reject'|'blacklist'|'deprecate'|'batch_reject', reason }
    const [facts, setFacts] = useState({ host: null, value: null })
    const factsData = facts.host === host ? facts.value : null
    const [factsQuery, setFactsQuery] = useState('')
    const [factsScope, setFactsScope] = useState(initialScope)
    const factsScopeRef = useRef(factsScope)
    factsScopeRef.current = factsScope
    const [factsLoading, setFactsLoading] = useState(false)
    const [factsError, setFactsError] = useState('')
    const [display, setDisplay] = useState(memoryInitialDisplay)
    const [selectedFact, setSelectedFact] = useState(null)
    const [listCount, setListCount] = useState(60)
    const [diffMode, setDiffMode] = useState('split')
    const [openMenuId, setOpenMenuId] = useState(null)
    const [refPreview, setRefPreview] = useState(null)
    const [highlightFactId, setHighlightFactId] = useState(null)
    const [refNotice, setRefNotice] = useState(null)
    const [refCacheVersion, setRefCacheVersion] = useState(0)
    const [energyFilter, setEnergyFilter] = useState(null)
    const [energyTrayOpen, setEnergyTrayOpen] = useState(false)
    const factsRequest = useRef(0), tabChosen = useRef(Boolean(initialTarget.current?.tab || initialTarget.current?.scope))
    const camera = useRef(memorySphereCamera()), listTarget = useRef(null)
    const refFactsCache = useRef(new Map()), highlightTimer = useRef(null), pendingLocateId = useRef(null)
    const data = host === 'local' ? localSummary.data : remoteData
    const loadError = host === 'local' ? localSummary.error : remoteError
    const recoveryNeeded = host === 'local' ? localSummary.recoveryNeeded : remoteRecovery
    const pending = data?.pending ?? []
    const stats = data?.stats ?? { pending: pending.length, facts: 0, root: '' }
    const activeFacts = stats.active_facts ?? stats.facts ?? 0
    const maxEnergy = data?.max_energy ?? 15
    const energyAuthors = data?.energy_by_author ?? []
    const normalizedEnergy = useMemo(() => normalizeEnergyAuthors(energyAuthors, maxEnergy), [energyAuthors, maxEnergy])
    const authorSubjectMap = useMemo(() => {
      const map = new Map()
      for (const row of energyAuthors) {
        if (row?.author && row?.subject && !row.author.startsWith('auto_digest')) map.set(row.author, row.subject)
      }
      for (const row of normalizedEnergy) {
        if (row.subject && !map.has(row.key)) map.set(row.key, row.subject)
      }
      return map
    }, [energyAuthors, normalizedEnergy])
    const visiblePending = useMemo(
      () => energyFilter ? pending.filter(item => canonicalMemoryItemKey(item, authorSubjectMap) === energyFilter) : pending,
      [pending, energyFilter, authorSubjectMap],
    )
    const visiblePendingIds = useMemo(() => new Set(visiblePending.map(item => item.id)), [visiblePending])
    const activeSelectedIds = useMemo(() => {
      const next = new Set()
      if (selectedIds && typeof selectedIds[Symbol.iterator] === 'function') {
        for (const id of selectedIds) if (visiblePendingIds.has(id)) next.add(id)
      }
      return next
    }, [selectedIds, visiblePendingIds])
    const factsList = Array.isArray(factsData?.facts) ? factsData.facts : null
    const visibleFacts = useMemo(
      () => !factsList ? [] : (energyFilter ? factsList.filter(fact => canonicalMemoryItemKey(fact, authorSubjectMap) === energyFilter) : factsList),
      [factsList, energyFilter, authorSubjectMap],
    )
    const model = useMemo(() => memoryGraphModel(visibleFacts, factsData?.edges), [visibleFacts, factsData])
    const chooseFact = id => {
      setSelectedFact(id)
      setReasonTarget(null)
    }
    const switchDisplay = (next, id = selectedFact) => {
      if (next === display) return
      chooseFact(id)
      setDisplay(next)
      try { localStorage.setItem(MEMORY_DISPLAY_KEY, next) } catch {}
      if (next === 'list') setListCount(Math.max(60, (model.byId.get(id)?.index ?? 0) + 1))
    }
    useEffect(() => {
      if (display === 'list' && selectedFact) listTarget.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    }, [display, selectedFact, highlightFactId])
    const clearBatchRejectReason = () => setReasonTarget(curr => (curr?.kind === 'batch_reject' ? null : curr))
    useEffect(() => () => { if (highlightTimer.current) clearTimeout(highlightTimer.current) }, [])
    useEffect(() => {
      setSelectedIds(prev => {
        if (!prev.size) return prev
        let changed = false
        const next = new Set()
        for (const id of prev) {
          if (visiblePendingIds.has(id)) next.add(id)
          else changed = true
        }
        return changed ? next : prev
      })
      if (activeSelectedIds.size === 0) clearBatchRejectReason()
    }, [visiblePendingIds, activeSelectedIds.size])
    const chooseTab = next => {
      tabChosen.current = true
      setTab(next)
      setOpenMenuId(null)
      setRefPreview(null)
      setRefNotice(null)
    }
    const switchHost = next => {
      factsRequest.current++
      setHost(next); setFactsQuery(''); setFactsScope(''); chooseFact(null)
      setFactsError(''); setFactsLoading(false); setFacts({ host: null, value: null })
      setOpenMenuId(null); setRefPreview(null); setRefNotice(null); setHighlightFactId(null)
      setEnergyFilter(null); setEnergyTrayOpen(false)
      camera.current = memorySphereCamera()
    }
    const toggleEnergyFilter = key => {
      const nextFilter = energyFilter === key ? null : key
      setEnergyFilter(nextFilter)
      if (nextFilter) {
        const allowed = new Set(pending.filter(item => canonicalMemoryItemKey(item, authorSubjectMap) === nextFilter).map(item => item.id))
        let remaining = 0
        if (selectedIds && typeof selectedIds[Symbol.iterator] === 'function') {
          for (const id of selectedIds) if (allowed.has(id)) remaining++
        }
        if (remaining === 0) clearBatchRejectReason()
        setSelectedIds(prev => {
          if (!prev.size) return prev
          let changed = false
          const next = new Set()
          for (const id of prev) {
            if (allowed.has(id)) next.add(id)
            else changed = true
          }
          return changed ? next : prev
        })
      }
    }
    const clearEnergyFilter = () => setEnergyFilter(null)
    const needsReviewCount = typeof stats.needs_review === 'number'
      ? stats.needs_review
      : (factsList ? factsList.filter(fact => fact.health?.needs_review).length : null)
    const totalRecallCount = factsList
      ? factsList.reduce((sum, fact) => sum + (typeof fact.recall_count === 'number' && Number.isFinite(fact.recall_count) ? fact.recall_count : 0), 0)
      : null

    // Open the library on a quiet queue. A refresh must never tear a reader
    // away from the current tab, even when new proposals arrive.
    useEffect(() => {
      if (!data || tabChosen.current) return
      tabChosen.current = true
      if (!pending.length && activeFacts > 0) setTab('facts')
    }, [host, data])

    const reloadPending = async (targetHost = host) => {
      setActionError('')
      try {
        if (targetHost === 'local') {
          await refreshMemory('local')
        } else {
          setRemoteError(''); setRemoteRecovery(false)
          const next = await memoryCall('', null, targetHost)
          setRemoteData(next, targetHost)
        }
      } catch (error) {
        if (targetHost !== 'local') {
          setRemoteError(memoryErrorText(error))
          setRemoteRecovery(error.code === 'KODE_SERVICE_UPDATE_REQUIRED')
        }
      }
    }
    const loadFacts = async (q = factsQuery, scope = factsScope, targetHost = host) => {
      if (targetHost !== hostRef.current) return
      const request = ++factsRequest.current
      setFactsLoading(true); setFactsError('')
      try {
        const qs = new URLSearchParams({ view: 'facts', limit: '1000', graph: '1' })
        if (q.trim()) qs.set('q', q.trim())
        if (scope.trim()) qs.set('scope', scope.trim())
        const value = await memoryCall(`?${qs.toString()}`, null, targetHost)
        if (request !== factsRequest.current || targetHost !== hostRef.current) return
        if (facts.q !== q.trim() || facts.scope !== scope) {
          setListCount(60)
          camera.current = memorySphereCamera()
        }
        setSelectedFact(id => value.facts?.some(fact => fact.id === id) ? id : null)
        setFacts({ host: targetHost, value, q: q.trim(), scope })
      } catch (error) {
        if (request === factsRequest.current) setFactsError(memoryErrorText(error))
      } finally {
        if (request === factsRequest.current) setFactsLoading(false)
      }
    }
    // Read the latest filters if they changed while Git was running.
    const refreshAfterGit = useRef(null)
    refreshAfterGit.current = async targetHost => {
      if (targetHost !== hostRef.current) return
      if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id: '' }))
      await Promise.all([reloadPending(targetHost), loadFacts(factsQuery, factsScope, targetHost)])
    }
    useEffect(() => {
      setSelectedIds(new Set()); setEditingId(null); setReasonTarget(null); setNotice(''); setActionError('')
      void reloadPending(host)
    }, [host])
    useEffect(() => {
      const applyTarget = () => {
        const target = consumeMemoryPageTarget()
        if (!target) return
        setShowGitSettings(Boolean(target.gitSettings))
        const nextHost = target.host ?? hostRef.current
        if (target.host && target.host !== hostRef.current) {
          hostRef.current = target.host
          setHost(target.host)
        }
        const nextScope = typeof target.scope === 'string' ? target.scope : factsScopeRef.current
        if (typeof target.scope === 'string') {
          factsScopeRef.current = nextScope
          setFactsScope(nextScope)
          setFactsQuery('')
        }
        const nextTab = target.tab ?? (target.scope ? 'facts' : undefined)
        if (nextTab) {
          tabChosen.current = true
          setTab(nextTab)
        }
        if (nextTab === 'facts' || (typeof target.scope === 'string' && (!nextTab || nextTab === 'facts'))) {
          void loadFacts('', nextScope, nextHost)
        }
      }
      applyTarget()
      if (typeof window === 'undefined') return
      window.addEventListener?.('kode-memory-target', applyTarget)
      return () => window.removeEventListener?.('kode-memory-target', applyTarget)
    }, [])
    useEffect(() => {
      if (tab === 'facts') void loadFacts(factsQuery, factsScopeRef.current, host)
      return () => { factsRequest.current++ }
    }, [host, tab])

    const reviewOne = async (item, verdict, label) => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        const res = await memoryCall('', { action: 'review', id: item.id, verdict }, host)
        setEditingId(null); setReasonTarget(null)
        setSelectedIds(prev => { const next = new Set(prev); next.delete(item.id); return next })
        const energyText = typeof res.author_energy === 'number' ? kodeT('，能量余额 {energy} / {max}', { energy: res.author_energy.toFixed(1), max: (res.max_energy ?? maxEnergy).toFixed(0) }) : ''
        setNotice(`${label}${energyText}`)
        await reloadPending(host)
        if (tab === 'facts') await loadFacts(factsQuery, factsScope, host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const batchReview = async (kind, reason = '') => {
      const items = visiblePending.filter(item => activeSelectedIds.has(item.id))
      if (!items.length) {
        clearBatchRejectReason()
        return
      }
      setBusy(true); setActionError(''); setNotice('')
      let okCount = 0
      try {
        for (const item of items) {
          const verdict = kind === 'approve' ? { kind: 'approve' } : { kind: 'reject', reason: reason || '批量拒绝' }
          await memoryCall('', { action: 'review', id: item.id, verdict }, host)
          okCount++
        }
        setSelectedIds(new Set()); setReasonTarget(null)
        setNotice(kind === 'approve' ? kodeT('已批量批准 {n} 条提议', { n: okCount }) : kodeT('已批量拒绝 {n} 条提议', { n: okCount }))
        await reloadPending(host)
      } catch (error) {
        setActionError(kodeT('已完成 {done}/{total} 条：{error}', { done: okCount, total: items.length, error: memoryErrorText(error) }))
        await reloadPending(host)
      } finally {
        setBusy(false)
      }
    }
    const verifyFact = async id => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        await memoryCall('', { action: 'verify', id }, host)
        if (hostRef.current !== host) return
        setNotice(kodeT('已确认记忆仍有效'))
        if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id }))
        else await loadFacts(factsQuery, factsScope, host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const deprecateFact = async (id, reason) => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        await memoryCall('', { action: 'deprecate', id, reason: reason || '由人工废弃' }, host)
        setReasonTarget(null)
        setNotice('已废弃该条记忆')
        if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id }))
        else await loadFacts(factsQuery, factsScope, host)
        await reloadPending(host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const startEdit = item => {
      setReasonTarget(null)
      setEditingId(item.id)
      setEditDraft({
        title: item.title ?? '',
        scope: item.scope ?? 'shared',
        body: item.body ?? '',
        tags: Array.isArray(item.tags) ? item.tags.join(', ') : '',
        confidence: String(item.confidence ?? 0.8),
      })
    }
    const toggleSelect = id => {
      if (activeSelectedIds.size === 1 && activeSelectedIds.has(id)) clearBatchRejectReason()
      setSelectedIds(prev => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id); else next.add(id)
        return next
      })
    }
    const refMap = useMemo(() => {
      const map = new Map()
      for (const item of pending) if (item?.id) map.set(item.id, item)
      for (const fact of factsData?.facts ?? []) if (fact?.id) map.set(fact.id, fact)
      for (const fact of refFactsCache.current.get(host) ?? []) if (fact?.id && !map.has(fact.id)) map.set(fact.id, fact)
      return map
    }, [pending, factsData, host, refCacheVersion])
    const triggerFactHighlight = id => {
      setHighlightFactId(id)
      if (highlightTimer.current) clearTimeout(highlightTimer.current)
      highlightTimer.current = setTimeout(() => setHighlightFactId(curr => curr === id ? null : curr), 2400)
    }
    useEffect(() => {
      if (tab !== 'facts' || !pendingLocateId.current || !Array.isArray(factsData?.facts)) return
      const targetId = pendingLocateId.current
      pendingLocateId.current = null
      const idx = factsData.facts.findIndex(fact => fact.id === targetId)
      if (idx >= 0) {
        if (idx >= listCount) setListCount(Math.max(60, idx + 1))
        setSelectedFact(targetId)
        triggerFactHighlight(targetId)
      }
    }, [tab, factsData])
    const handleRefClick = async ({ id, label, opener = null }) => {
      if (!id) return
      if (tab === 'facts') {
        const list = visibleFacts
        const idx = list.findIndex(fact => fact.id === id)
        if (idx >= 0) {
          setRefNotice(null)
          if (display === 'graph') {
            chooseFact(id)
          } else {
            if (idx >= listCount) setListCount(Math.max(60, idx + 1))
            setSelectedFact(id)
            triggerFactHighlight(id)
          }
        } else {
          setRefNotice({
            id,
            message: kodeT('目标记忆 {id} 不在当前视图或筛选范围内', { id: memoryRefShortId(id) }),
            canResetFilter: Boolean(factsQuery.trim() || factsScope || energyFilter),
          })
        }
        return
      }
      // Pending / Audit tabs: open read-only floating preview card.
      const existingFact = (factsData?.facts ?? []).find(f => f.id === id)
        ?? (refFactsCache.current.get(host) ?? []).find(f => f.id === id)
      if (existingFact) {
        setRefPreview({ id, label, opener, status: 'ready', fact: existingFact, isPending: false })
        return
      }
      const existingPending = pending.find(p => p.id === id)
      if (existingPending) {
        setRefPreview({ id, label, opener, status: 'ready', fact: existingPending, isPending: true })
        return
      }
      const targetHost = host
      setRefPreview({ id, label, opener, status: 'loading', fact: null, isPending: false })
      try {
        const res = await memoryCall('?view=facts&limit=1000', null, targetHost)
        if (hostRef.current !== targetHost) return
        const fetched = Array.isArray(res?.facts) ? res.facts : []
        refFactsCache.current.set(targetHost, fetched)
        setRefCacheVersion(v => v + 1)
        const found = fetched.find(f => f.id === id)
        setRefPreview(prev => prev?.id === id
          ? (found ? { id, label, opener: prev.opener, status: 'ready', fact: found, isPending: false } : { id, label, opener: prev.opener, status: 'missing', fact: null, isPending: false })
          : prev)
      } catch (error) {
        if (hostRef.current !== targetHost) return
        setRefPreview(prev => prev?.id === id
          ? { id, label, opener: prev.opener, status: 'error', fact: null, isPending: false, error: memoryErrorText(error) }
          : prev)
      }
    }
    const openRefInFacts = id => {
      setRefPreview(null)
      pendingLocateId.current = id
      tabChosen.current = true
      setTab('facts')
      if (display !== 'list') {
        setDisplay('list')
        try { localStorage.setItem(MEMORY_DISPLAY_KEY, 'list') } catch {}
      }
      if (factsData?.facts?.some(f => f.id === id)) {
        const idx = factsData.facts.findIndex(f => f.id === id)
        if (idx >= listCount) setListCount(Math.max(60, idx + 1))
        setSelectedFact(id)
        triggerFactHighlight(id)
        pendingLocateId.current = null
      }
    }
    // The parts of one stored entry, shared by the list, the graph inspector and the audit panes.
    // `emphasized` raises the review action to primary; `body` swaps in a compared (diffed) body.
    const factParts = (fact, { inspector = false, emphasized = false, body, differ, clamp } = {}) => {
      const depTarget = reasonTarget?.id === fact.id && reasonTarget?.kind === 'deprecate' ? reasonTarget : null
      const healthStatus = !fact.health ? null
        : fact.health.expired ? { state: 'flagged', label: kodeT('已到期') }
        : fact.health.needs_review ? { state: 'needs_review', label: kodeT('待复核') }
        : fact.health.invalid_count > 0 ? { state: 'flagged', label: kodeT('存疑 {n}', { n: fact.health.invalid_count }) }
        : { state: 'used', label: kodeT('已验证') }
      const scopeSubject = fact.scope_subject
      const isAutoDigestAuthor = fact.author === 'auto_digest' || fact.author?.startsWith?.('auto_digest:') || fact.subject?.type === 'auto_digest'
      const authorSubject = isAutoDigestAuthor
        ? { type: 'auto_digest' }
        : (fact.subject?.type === 'bot' ? fact.subject : (authorSubjectMap.get(fact.author) ?? fact.subject))
      const showAuthorChip = shouldShowAuthorChip(scopeSubject, authorSubject, fact.scope, fact.author)
      const due = emphasized || !!fact.health?.needs_review
      const hasRecall = typeof fact.recall_count === 'number' && Number.isFinite(fact.recall_count)
      const shouldClamp = clamp ?? (!inspector && !body)
      return [
        h('div', { key: 'head', className: 'kode-memory-card-head' },
          h('div', { className: 'kode-memory-card-head-left' },
            fact.kind && h('span', { className: 'kode-agent-tag kode-memory-kind-pill', 'data-kind': fact.kind }, MEMORY_KIND_LABELS[fact.kind] ?? fact.kind),
            h(MemorySubject, { subject: scopeSubject, scope: fact.scope, host, badge: true }),
            showAuthorChip && h('span', { className: 'kode-memory-author-subject' },
              h(MemorySubject, { subject: authorSubject, scope: fact.author, host })),
            healthStatus && h('span', { className: 'kode-agent-tag kode-memory-health-pill', 'data-health': healthStatus.state }, healthStatus.label)),
          h('div', { className: 'kode-memory-card-head-right' },
            (hasRecall || fact.created) && h('span', { className: 'kode-memory-meta' },
              hasRecall ? kodeT('命中 {n} 次', { n: fact.recall_count }) : '',
              hasRecall && fact.created ? ' · ' : '',
              fact.created ? formatMemoryTime(fact.created) : ''),
            h(MemoryIdChip, { id: fact.id }))),
        h('div', { key: 'stage', className: 'kode-memory-card-stage' },
          (fact.title || model.byId.get(fact.id)?.label || memoryLead(fact.body || fact.snippet)) &&
            h('strong', { className: 'kode-memory-title' }, h(MemoryText, { value: shortMemoryTitle(fact.title || model.byId.get(fact.id)?.label || memoryLead(fact.body || fact.snippet)) })),
          h(MemoryBody, { text: fact.body || fact.snippet || '', nodes: body, clamp: shouldClamp, onRefClick: handleRefClick, refMap }),
          h(MemorySources, { item: fact, host, openSession, differ, health: fact.health, onRefClick: handleRefClick, refMap })),
        h('div', { key: 'footer', className: 'kode-memory-card-footer' },
          Array.isArray(fact.tags) && fact.tags.length > 0 && h('div', { className: 'kode-memory-tags' },
            ...fact.tags.map(tag => h('span', { key: tag, className: 'kode-agent-tag kode-memory-tag' }, `#${tag}`))),
          !depTarget && h('div', { className: 'kode-memory-actions' },
            !inspector && h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => switchDisplay('graph', fact.id) },
              memoryGraphIcon('graph', 14), '在星图中定位'),
            fact.health && h(Button, { type: 'button', variant: due ? 'primary' : 'outline', size: 'sm', disabled: busy, onClick: () => void verifyFact(fact.id) }, kodeT('确认仍有效')),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-delete', disabled: busy, onClick: () => setReasonTarget({ id: fact.id, kind: 'deprecate', reason: '' }) }, '废弃'))),
        depTarget && h('form', {
          className: 'kode-memory-reason-form',
          key: 'reason',
          onSubmit: event => { event.preventDefault(); void deprecateFact(fact.id, depTarget.reason.trim()) },
        },
          h('label', { className: 'kode-field' },
            h('span', null, '废弃原因（软删除，不再参与检索）'),
            h('input', { type: 'text', autoFocus: true, value: depTarget.reason, placeholder: '例如：已过时或被新规则替代', onChange: e => setReasonTarget({ ...depTarget, reason: e.target.value }) })),
          h('div', { className: 'kode-settings-footer' },
            h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
            h(Button, { type: 'submit', variant: 'primary', disabled: busy }, '确认废弃'))),
      ]
    }
    const renderFact = (fact, inspector) => {
      const factHealthState = !fact.health ? undefined
        : fact.health.expired ? 'flagged'
        : fact.health.needs_review ? 'needs_review'
        : fact.health.invalid_count > 0 ? 'flagged'
        : 'used'
      return h(inspector ? 'article' : 'li', {
        key: fact.id,
        className: 'kode-agent-row kode-memory-card',
        ref: !inspector && selectedFact === fact.id ? listTarget : undefined,
        'data-fact': 'true',
        'data-kind': fact.kind || undefined,
        'data-health': factHealthState,
        'data-selected': !inspector && selectedFact === fact.id ? 'true' : undefined,
        'data-highlighted': !inspector && highlightFactId === fact.id ? 'true' : undefined,
      }, ...factParts(fact, { inspector }))
    }
    const allSelected = visiblePending.length > 0 && visiblePending.every(item => activeSelectedIds.has(item.id))
    const hostOptions = (hostsData?.hosts ?? [{ id: 'local', name: '此计算机' }]).map(row => ({ value: row.id, label: row.name }))
    const showHostPicker = hostsLoaded ? hostOptions.length > 1 : memoryHostPickerHint()
    useEffect(() => { if (hostsLoaded) rememberMemoryHostPicker(hostOptions.length > 1) }, [hostsLoaded, hostOptions.length])
    const [showGitSettings, setShowGitSettings] = useState(Boolean(initialTarget.current?.gitSettings))
    const git = typeof useMemoryGit === 'function'
      ? useMemoryGit({ host, refresh: gitRefresh, onSynced: () => refreshAfterGit.current(host) })
      : null

    useEffect(() => {
      if (showGitSettings && git?.status) {
        git.openSettings()
        setShowGitSettings(false)
      }
    }, [showGitSettings, git?.status])

    const exposedEnergy = normalizedEnergy.filter(row => row.state !== 'full' || row.key === energyFilter)
    const hiddenFullCount = normalizedEnergy.length - exposedEnergy.length
    const activeEnergyRow = energyFilter ? normalizedEnergy.find(row => row.key === energyFilter) : null
    const activeEnergyLabel = activeEnergyRow?.label ?? (energyFilter ? memorySubjectLabel(authorSubjectMap.get(energyFilter), energyFilter) : '')
    const lowEnergyCount = normalizedEnergy.filter(row => row.state === 'low').length
    const deductedEnergyCount = normalizedEnergy.filter(row => row.state === 'deducted').length
    const fullEnergyCount = normalizedEnergy.length - lowEnergyCount - deductedEnergyCount
    const energyTraySummary = [
      lowEnergyCount > 0 && kodeT('低能 {n}', { n: lowEnergyCount }),
      deductedEnergyCount > 0 && kodeT('扣能 {n}', { n: deductedEnergyCount }),
      fullEnergyCount > 0 && kodeT('满能 {n}', { n: fullEnergyCount }),
    ].filter(Boolean).join(' · ')
    const renderEnergyChip = (row, className) => {
      const isActive = energyFilter === row.key
      const titleText = `${row.label}: ${row.energy.toFixed(1)}/${row.max.toFixed(0)} · ` + (isActive ? kodeT('点击取消筛选') : kodeT('点击筛选 {name} 的记忆', { name: row.label }))
      return h('button', {
        key: row.key,
        type: 'button',
        className,
        'data-key': row.key,
        'data-state': row.state,
        'data-low': row.state === 'low' ? 'true' : undefined,
        'data-active': isActive ? 'true' : undefined,
        'aria-pressed': isActive,
        title: titleText,
        onClick: () => toggleEnergyFilter(row.key),
      },
        h(MemorySubject, { subject: row.subject, scope: row.key, host }),
        h('span', { className: 'kode-memory-energy-bar', 'aria-hidden': true },
          h('span', { style: { width: `${Math.round(row.ratio * 100)}%` } })),
        h('span', { className: 'kode-memory-energy-val' }, `${row.energy.toFixed(1)}/${row.max.toFixed(0)}`))
    }
    const renderFilterChip = (shownCount, totalCount) => energyFilter && h('span', { className: 'kode-memory-filter-chip' },
      h('span', null, kodeT('筛选：{name}', { name: activeEnergyLabel }), ' ', h('span', { className: 'kode-memory-filter-count' }, `(${shownCount}/${totalCount})`)),
      h('button', {
        type: 'button',
        className: 'kode-memory-filter-clear',
        'aria-label': kodeT('清除筛选'),
        onClick: clearEnergyFilter,
      }, '× ', kodeT('清除')))

    return h('div', { className: 'kode-settings-page kode-agent-settings kode-memory-page' },
      h('header', { className: 'kode-settings-brand' },
        h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, h(MemoryNavIcon, { size: 16 })),
        h('div', { className: 'kode-settings-brand-meta' },
          h('h2', null, '共享记忆'),
          h('p', { className: 'kode-memory-subtitle' }, '跨伙伴提炼工程经验与避坑准则，审批后自动纳入跨会话检索与图谱关联')),
        h('div', { className: 'kode-memory-brand-controls' },
          showHostPicker && h('div', { className: 'kode-memory-host-picker' },
            // Until the host list arrives, hold the picker's slot (when it was shown last time) with the current host, inert.
            h(SelectField, { label: '主机', showLabel: false, value: host, options: hostsLoaded ? hostOptions : [{ value: host, label: host === 'local' ? '此计算机' : host }], disabled: !hostsLoaded || busy, onChange: switchHost })),
          git && h(MemoryGitCapsule, { git }),
          h(DigestSettings, { key: host, host, variant: 'popover' }),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-memory-refresh-btn', disabled: busy, title: kodeT('刷新'), onClick: () => { setGitRefresh(v => v + 1); if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id: '' })); void reloadPending(host); if (tab === 'facts') void loadFacts(factsQuery, factsScope, host) } },
            h(IconRefreshOutlineRegular, { size: 13 }), h('span', { className: 'kode-memory-refresh-label' }, kodeT('刷新'))))),
      h('div', { className: 'kode-settings-layout' },
        h('div', { className: 'kode-memory-toolbar' },
          h('nav', { className: 'kode-settings-nav', 'aria-label': '共享记忆视图' },
            h('button', { type: 'button', id: 'kode-memory-tab-pending', 'aria-current': tab === 'pending' ? 'page' : undefined, 'aria-controls': 'kode-memory-pending', onClick: () => chooseTab('pending') },
              // Counts are unknown until this host answers; never show a false 0.
              data ? kodeT('待审批 ({n})', { n: stats.pending ?? pending.length }) : '待审批 (—)'),
            h('button', { type: 'button', id: 'kode-memory-tab-facts', 'aria-current': tab === 'facts' ? 'page' : undefined, 'aria-controls': 'kode-memory-facts', onClick: () => chooseTab('facts') },
              data ? kodeT('已入库 ({n})', { n: activeFacts }) : '已入库 (—)'),
            h('button', { type: 'button', id: 'kode-memory-tab-audit', 'aria-current': tab === 'audit' ? 'page' : undefined, 'aria-controls': 'kode-memory-audit', onClick: () => chooseTab('audit') }, '整理与审计')),
          h('div', { className: 'kode-memory-energy-inline', 'aria-label': '作者能量状态' },
            normalizedEnergy.length > 0 && (exposedEnergy.length === 0
              ? h('button', {
                  type: 'button',
                  className: 'kode-memory-energy-expand is-all-full',
                  'aria-expanded': energyTrayOpen,
                  'aria-controls': 'kode-memory-energy-tray',
                  title: kodeT('能量上限 {max}', { max: String(maxEnergy) }) + kodeT(' · 批准后全额返还，6 小时恢复至上限'),
                  onClick: () => setEnergyTrayOpen(v => !v),
                },
                  h('span', { className: 'kode-memory-status-dot', 'data-tone': 'ok', 'aria-hidden': true }),
                  energyTrayOpen ? kodeT('收起全部') + ' ▴' : kodeT('全部 {n} 位满能', { n: normalizedEnergy.length }) + ' ▾')
              : h(React.Fragment, null,
                  h('span', { className: 'kode-memory-energy-label', title: kodeT('能量上限 {max}', { max: String(maxEnergy) }) + kodeT(' · 批准后全额返还，6 小时恢复至上限') }, kodeT('能量')),
                  ...exposedEnergy.map(row => renderEnergyChip(row, 'kode-memory-energy-pill')),
                  (hiddenFullCount > 0 || energyTrayOpen) && h('button', {
                    type: 'button',
                    className: 'kode-memory-energy-expand',
                    'aria-expanded': energyTrayOpen,
                    'aria-controls': 'kode-memory-energy-tray',
                    title: kodeT('能量上限 {max}', { max: String(maxEnergy) }) + kodeT(' · 批准后全额返还，6 小时恢复至上限'),
                    onClick: () => setEnergyTrayOpen(v => !v),
                  }, energyTrayOpen ? kodeT('收起全部') + ' ▴' : kodeT('+{n} 位满能', { n: hiddenFullCount }) + ' ▾'))))),
        git && h(MemoryGitAlertBanner, { git }),
        energyTrayOpen && normalizedEnergy.length > 0 && h('div', {
          id: 'kode-memory-energy-tray',
          className: 'kode-memory-energy-tray',
          role: 'region',
          'aria-label': kodeT('伙伴能量（{n}）', { n: normalizedEnergy.length }),
        },
          h('div', { className: 'kode-memory-energy-tray-head' },
            h('div', { className: 'kode-memory-energy-tray-title' },
              h('strong', null, kodeT('伙伴能量（{n}）', { n: normalizedEnergy.length })),
              energyTraySummary && h('span', null, ' · ', energyTraySummary)),
            h('div', { className: 'kode-memory-energy-tray-meta' },
              h('span', null, kodeT('能量上限 {max}', { max: String(maxEnergy) }), kodeT(' · 批准后全额返还，6 小时恢复至上限')),
              h('button', { type: 'button', className: 'kode-memory-energy-tray-close', onClick: () => setEnergyTrayOpen(false) }, kodeT('收起')))),
          h('div', { className: 'kode-memory-energy-grid' },
            ...normalizedEnergy.map(row => renderEnergyChip(row, 'kode-memory-energy-cell')))),
        h('section', { id: `kode-memory-${tab}`, className: 'kode-settings-section', tabIndex: -1, 'aria-label': tab === 'pending' ? '待审批记忆' : tab === 'audit' ? '整理与审计' : '已入库记忆' },
          notice && h('p', { role: 'status', className: 'kode-saved kode-memory-notice' }, notice),
          h(Failure, { text: actionError || loadError }),
          recoveryNeeded && slots && h(ServiceRecoveryLink, { host, slots }),

          tab === 'pending' && h('div', { className: 'kode-memory-content' },
        h('div', { className: 'kode-memory-queue-bar' },
          h('div', { className: 'kode-memory-queue-left' },
            h('span', { className: 'kode-memory-queue-title' }, kodeT('待审批队列')),
            energyFilter
              ? renderFilterChip(visiblePending.length, pending.length)
              : h('span', { className: 'kode-memory-queue-hint' }, kodeT('按提交主体分组 · 批准后自动返还能量'))),
          h('div', { className: 'kode-memory-queue-right' },
            visiblePending.length > 0 && h(Button, {
              type: 'button', variant: 'outline', size: 'sm', className: 'kode-memory-select-all',
              'aria-pressed': allSelected,
              onClick: () => {
                if (allSelected) clearBatchRejectReason()
                setSelectedIds(allSelected ? new Set() : new Set(visiblePending.map(p => p.id)))
              },
            }, allSelected ? '取消全选' : kodeT('全选 ({n})', { n: visiblePending.length })))),
        reasonTarget?.kind === 'batch_reject' && activeSelectedIds.size > 0 && h('form', {
          className: 'kode-agent-row kode-memory-reason-form kode-memory-batch-reason',
          onSubmit: event => { event.preventDefault(); void batchReview('reject', reasonTarget.reason.trim()) },
        },
          h('label', { className: 'kode-field' },
            h('span', null, kodeT('批量拒绝 {n} 条提议的理由（可选）', { n: activeSelectedIds.size })),
            h('input', { type: 'text', autoFocus: true, value: reasonTarget.reason, placeholder: '例如：内容过时或过于具体', onChange: e => setReasonTarget({ ...reasonTarget, reason: e.target.value }) })),
          h('div', { className: 'kode-settings-footer' },
            h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
            h(Button, { type: 'submit', variant: 'primary', disabled: busy }, '确认批量拒绝'))),

        !data && !loadError && h(MemoryCardsPlaceholder, { label: '正在读取待审批记忆', actions: ['批准', '编辑后批准', '拒绝', '拉黑'], metaWidth: '8em' }),
        data && !pending.length && !loadError && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, '暂无待审批的记忆提议')),
        data && pending.length > 0 && !visiblePending.length && !loadError && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, kodeT('当前筛选条件下暂无待审批记忆')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: clearEnergyFilter }, kodeT('清除筛选'))),

        visiblePending.length > 0 && h('div', { className: 'kode-memory-list-frame' },
          h('ul', { className: 'kode-agent-rows kode-memory-grid' },
            ...memorySections(visiblePending, item => {
              const isEditing = editingId === item.id
              const itemReason = reasonTarget?.id === item.id ? reasonTarget : null
              const itemMax = item.max_energy ?? maxEnergy
              const itemEnergy = item.author_energy ?? itemMax
              const energyRatio = Math.max(0, Math.min(1, itemEnergy / (itemMax || 15)))
              const isSelected = activeSelectedIds.has(item.id)
              const isDiff = Boolean(item.supersedes && item.superseded_body)
              const scopeSubject = item.scope_subject
              const isAutoDigestAuthor = item.author === 'auto_digest' || item.author?.startsWith?.('auto_digest:') || item.subject?.type === 'auto_digest'
              const authorSubject = isAutoDigestAuthor
                ? { type: 'auto_digest' }
                : (item.subject?.type === 'bot' ? item.subject : (authorSubjectMap.get(item.author) ?? item.subject))
              const authorName = memorySubjectLabel(authorSubject, item.author)
              const showAuthorChip = shouldShowAuthorChip(scopeSubject, authorSubject, item.scope, item.author)
              const energySummary = kodeT('{author} · 能量 {energy}/{max} · 置信度 {confidence}', {
                author: authorName,
                energy: itemEnergy.toFixed(1),
                max: itemMax.toFixed(0),
                confidence: (item.confidence ?? 0.8).toFixed(2),
              })
              return h('li', {
                key: item.id,
                className: 'kode-agent-row kode-memory-card',
                'data-pending': 'true',
                'data-kind': item.kind || undefined,
                'data-span': isDiff ? 'true' : undefined,
                'data-selected': isSelected ? 'true' : undefined,
                'data-editing': isEditing ? 'true' : undefined,
              },
                h('div', { className: 'kode-memory-card-head' },
                  h('div', { className: 'kode-memory-card-head-left' },
                    visiblePending.length > 0 && h('input', { type: 'checkbox', className: 'kode-memory-card-check', 'aria-label': kodeT('选择 {name}', { name: item.title || item.id }), checked: isSelected, onChange: () => toggleSelect(item.id) }),
                    item.kind && h('span', { className: 'kode-agent-tag kode-memory-kind-pill', 'data-kind': item.kind }, MEMORY_KIND_LABELS[item.kind] ?? item.kind),
                    h(MemorySubject, { subject: scopeSubject, scope: item.scope, host, badge: true }),
                    showAuthorChip && h('span', { className: 'kode-memory-author-subject' },
                      h(MemorySubject, { subject: authorSubject, scope: item.author, host })),
                    item.supersedes && h('span', { className: 'kode-agent-tag kode-memory-supersedes-badge' }, kodeT('替代旧记忆'))),
                  h('div', { className: 'kode-memory-card-head-right', title: energySummary },
                    h('span', { className: 'kode-memory-energy-inline', 'data-low': energyRatio < 0.35 ? 'true' : undefined, title: kodeT('作者能量 {energy}/{max}', { energy: itemEnergy.toFixed(1), max: itemMax.toFixed(0) }) },
                      h('span', { className: 'kode-memory-energy-mini-bar', 'aria-hidden': true }, h('span', { style: { width: `${Math.round(energyRatio * 100)}%` } })),
                      h('span', null, `${itemEnergy.toFixed(1)}/${itemMax.toFixed(0)}`)),
                    h('span', { className: 'kode-memory-author-meta' },
                      kodeT('置信度 {confidence}', { confidence: (item.confidence ?? 0.8).toFixed(2) })),
                    item.created && h('span', { className: 'kode-memory-meta' }, formatMemoryTime(item.created)),
                    h(MemoryIdChip, { id: item.id }))),
                h('div', { className: 'kode-memory-card-stage' },
                  h('strong', { className: 'kode-memory-title' }, h(MemoryText, { value: shortMemoryTitle(item.title || item.id) || item.id })),
                  item.supersedes && !item.superseded_body && h('p', { className: 'kode-config-note kode-memory-supersedes' }, kodeT('将替代旧记忆：{name}', { name: item.supersedes })),
                  !isEditing && (isDiff
                    ? h(MemorySupersedesDiff, {
                        oldText: item.superseded_body,
                        newText: item.body,
                        supersedesId: item.supersedes,
                        diffMode,
                        onDiffModeChange: setDiffMode,
                        onRefClick: handleRefClick,
                        refMap,
                      })
                    : h(MemoryBody, { text: item.body, clamp: true, onRefClick: handleRefClick, refMap })),
                  !isEditing && h(MemorySources, { item, host, openSession, rationale: item.rationale, onRefClick: handleRefClick, refMap })),
                !isEditing && h('div', { className: 'kode-memory-card-footer' },
                  Array.isArray(item.tags) && item.tags.length > 0 && h('div', { className: 'kode-memory-tags' },
                    ...item.tags.map(tag => h('span', { key: tag, className: 'kode-agent-tag kode-memory-tag' }, `#${tag}`))),
                  !itemReason && h('div', { className: 'kode-memory-actions' },
                    h(Button, { type: 'button', variant: 'primary', size: 'sm', className: 'kode-memory-approve-btn', disabled: busy, onClick: () => void reviewOne(item, { kind: 'approve' }, '已批准并入库') },
                      h(IconCheckOutlineRegular, { size: 13 }), '批准'),
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => startEdit(item) }, '编辑'),
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => setReasonTarget({ id: item.id, kind: 'reject', reason: '' }) }, '拒绝'),
                    h(MemoryPendingMoreMenu, {
                      id: item.id,
                      open: openMenuId === item.id,
                      disabled: busy,
                      onToggle: () => setOpenMenuId(curr => curr === item.id ? null : item.id),
                      onClose: () => setOpenMenuId(curr => curr === item.id ? null : curr),
                      onBlacklist: () => setReasonTarget({ id: item.id, kind: 'blacklist', reason: '' }),
                    }))),

                !isEditing && itemReason && h('form', {
                  className: 'kode-memory-reason-form',
                  onSubmit: event => {
                    event.preventDefault()
                    const kind = itemReason.kind === 'blacklist' ? 'blacklist' : 'reject'
                    const defaultReason = kind === 'blacklist' ? '垃圾或无效记忆' : '不需要入库'
                    void reviewOne(item, { kind, reason: itemReason.reason.trim() || defaultReason }, kind === 'blacklist' ? '已拉黑并归档' : '已拒绝并归档')
                  },
                },
                  h('label', { className: 'kode-field' },
                    h('span', null, itemReason.kind === 'blacklist' ? '拉黑原因（将额外扣除 2.0 能量）' : '拒绝原因（将额外扣除 0.5 能量）'),
                    h('input', { type: 'text', autoFocus: true, value: itemReason.reason, placeholder: '可选，记录归档原因', onChange: e => setReasonTarget({ ...itemReason, reason: e.target.value }) })),
                  h('div', { className: 'kode-settings-footer' },
                    h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
                    h(Button, { type: 'submit', variant: 'primary', disabled: busy }, itemReason.kind === 'blacklist' ? '确认拉黑' : '确认拒绝'))),

                isEditing && h(React.Fragment, null,
                  item.superseded_body && h('div', { className: 'kode-memory-diff-box is-old' },
                    h('span', { className: 'kode-memory-diff-label' }, '旧记忆将被替代'),
                    h('pre', { className: 'kode-memory-body kode-memory-diff-body' }, item.superseded_body)),
                  h('form', {
                    className: 'kode-agent-editor kode-memory-editor',
                    onSubmit: event => {
                      event.preventDefault()
                      const tags = editDraft.tags.split(',').map(s => s.trim()).filter(Boolean)
                      const parsedConfidence = Number.parseFloat(editDraft.confidence)
                      const confidence = Number.isFinite(parsedConfidence) ? Math.max(0, Math.min(1, parsedConfidence)) : undefined
                      void reviewOne(item, {
                        kind: 'edit_then_approve',
                        title: editDraft.title.trim() || null,
                        scope: editDraft.scope.trim() || null,
                        body: editDraft.body,
                        tags,
                        confidence,
                      }, '已编辑并批准入库')
                    },
                  },
                    h('div', { className: 'kode-watch-grid' },
                      h('label', { className: 'kode-field' },
                        h('span', null, '标题'),
                        h('input', { type: 'text', value: editDraft.title, onChange: e => setEditDraft({ ...editDraft, title: e.target.value }) })),
                      h('label', { className: 'kode-field' },
                        h('span', null, '作用域（如 shared 或 project:name）'),
                        h('input', { type: 'text', required: true, value: editDraft.scope, onChange: e => setEditDraft({ ...editDraft, scope: e.target.value }) }))),
                    h('label', { className: 'kode-field' },
                      h('span', null, '记忆正文'),
                      h('textarea', { rows: 5, required: true, value: editDraft.body, onChange: e => setEditDraft({ ...editDraft, body: e.target.value }) })),
                    h('div', { className: 'kode-watch-grid' },
                      h('label', { className: 'kode-field' },
                        h('span', null, '标签（英文逗号分隔）'),
                        h('input', { type: 'text', value: editDraft.tags, placeholder: 'uart, deploy, gotcha', onChange: e => setEditDraft({ ...editDraft, tags: e.target.value }) })),
                      h('label', { className: 'kode-field' },
                        h('span', null, '置信度（0.0 ~ 1.0）'),
                        h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: editDraft.confidence, onChange: e => setEditDraft({ ...editDraft, confidence: e.target.value }) }))),
                    h('div', { className: 'kode-settings-footer' },
                      h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setEditingId(null) }, '取消'),
                      h(Button, { type: 'submit', variant: 'primary', disabled: busy || !editDraft.body.trim() }, '保存并批准')))))
            }, host))),

        visiblePending.length > 0 && activeSelectedIds.size > 0 && h('div', {
          className: 'kode-memory-batch-bar is-floating',
          role: 'region',
          'aria-label': '批量审批',
        },
          h('label', { className: 'kode-memory-check' },
            h('input', { type: 'checkbox', checked: allSelected, onChange: () => {
              if (allSelected) clearBatchRejectReason()
              setSelectedIds(allSelected ? new Set() : new Set(visiblePending.map(p => p.id)))
            } }),
            h('span', null, kodeT('已选中 {n} 条', { n: activeSelectedIds.size }))),
          h('div', { className: 'kode-memory-batch-actions' },
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy, onClick: () => void batchReview('approve') }, kodeT('批量批准 ({n})', { n: activeSelectedIds.size })),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-delete', disabled: busy, onClick: () => setReasonTarget({ id: '__batch__', kind: 'batch_reject', reason: '' }) }, kodeT('批量拒绝 ({n})', { n: activeSelectedIds.size })),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => { setSelectedIds(new Set()); clearBatchRejectReason() } }, '取消')))),

      tab === 'audit' && h(MemoryAuditPanel, { key: host, host, hostLabel: hostOptions.find(option => option.value === host)?.label ?? host,
        refresh: auditRefresh.n, resolvedId: auditRefresh.id, busy, setBusy, reloadPending, factParts }),
      tab === 'facts' && h('div', { className: 'kode-memory-content' },
        h('div', { className: 'kode-memory-queue-bar' },
          h('div', { className: 'kode-memory-queue-left' },
            h('span', { className: 'kode-memory-queue-title' }, kodeT('已入库知识库')),
            (needsReviewCount != null || totalRecallCount != null) && h('span', { className: 'kode-memory-queue-metrics' },
              needsReviewCount != null && h('span', { className: 'kode-memory-queue-metric', 'data-warn': needsReviewCount > 0 ? 'true' : undefined },
                kodeT('待复核'), ' ', h('strong', null, String(needsReviewCount))),
              totalRecallCount != null && h('span', { className: 'kode-memory-queue-metric' },
                kodeT('累计命中'), ' ', h('strong', null, String(totalRecallCount)))),
            energyFilter && renderFilterChip(visibleFacts.length, factsList?.length ?? 0)),
          h('div', { className: 'kode-memory-queue-right' },
            h(MemoryDisplaySwitch, { value: display, change: switchDisplay }))),
        h('form', {
          className: 'kode-memory-search-bar',
          onSubmit: event => { event.preventDefault(); void loadFacts(factsQuery, factsScope, host) },
        },
          h('div', { className: 'kode-memory-search-input-wrap' },
            h(IconSearchOutlineRegular, { size: 14, className: 'kode-memory-search-icon', 'aria-hidden': true }),
            h('input', { type: 'search', value: factsQuery, placeholder: '搜索已入库记忆（关键词、模块、规范…）', onChange: e => {
              setFactsQuery(e.target.value)
              if (!e.target.value) void loadFacts('', factsScope, host)
            } })),
          h('select', { 'aria-label': '按作用域筛选', value: factsScope, onChange: e => { setFactsScope(e.target.value); void loadFacts(factsQuery, e.target.value, host) } },
            h('option', { value: '' }, '全部作用域'),
            factsScope && !(factsData?.scopes ?? []).includes(factsScope) && h('option', { value: factsScope }, memorySubjectLabel(factsData?.scope_subjects?.[factsScope], factsScope)),
            ...[[scope => scope.startsWith('bot:'), kodeT('伙伴')],
              [scope => scope.startsWith('project:'), kodeT('项目')],
              [scope => !/^(bot|project):/.test(scope), kodeT('共享记忆')]].map(([belongs, label]) => {
              const scopes = (factsData?.scopes ?? []).filter(belongs)
              return scopes.length > 0 && h('optgroup', { key: label, label },
                ...scopes.map(scope => h('option', { key: scope, value: scope }, memorySubjectLabel(factsData.scope_subjects?.[scope], scope))))
            })),
          h(Button, { type: 'submit', variant: 'outline', disabled: factsLoading }, factsLoading ? '搜索中…' : '搜索')),

        h(Failure, { text: factsError }),
        refNotice && h('div', { className: 'kode-memory-ref-notice', role: 'status' },
          h('span', null, refNotice.message),
          refNotice.canResetFilter && h(Button, {
            type: 'button',
            variant: 'outline',
            size: 'sm',
            onClick: () => {
              const targetId = refNotice.id
              setRefNotice(null)
              setFactsQuery('')
              setFactsScope('')
              setEnergyFilter(null)
              pendingLocateId.current = targetId
              void loadFacts('', '', host)
            },
          }, kodeT('重置筛选')),
          h('button', {
            type: 'button',
            className: 'kode-memory-ref-notice-close',
            'aria-label': kodeT('关闭提示'),
            onClick: () => setRefNotice(null),
          }, '×')),
        !factsData && !factsError && h(MemoryCardsPlaceholder, { label: '正在读取已入库记忆', actions: ['废弃'], metaWidth: '8em', count: data && !factsQuery && !factsScope ? activeFacts : undefined }),
        factsData && !factsLoading && !(factsData.facts?.length) && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, factsQuery.trim() || factsScope ? '没有匹配的记忆' : '暂无可显示的记忆'),
          !factsQuery.trim() && !factsScope && h('p', { className: 'kode-config-note' }, '提议获批后，记忆会显示在这里。Agent 只能搜索当前会话有权访问的记忆。')),
        factsData && !factsLoading && (factsData.facts?.length ?? 0) > 0 && !visibleFacts.length && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, kodeT('当前筛选条件下暂无已入库记忆')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: clearEnergyFilter }, kodeT('清除筛选'))),

        model.nodes.length > 0 && (display === 'graph'
          ? h(MemoryGraph, { key:host, model, camera, selectedId:selectedFact, choose:chooseFact, renderFact,
              legacy: !Array.isArray(factsData.edges), truncated:factsData.truncated, showList:() => switchDisplay('list') })
          : h(React.Fragment, null,
              factsData.truncated && h('p', { className: 'kode-config-note' }, '仅显示部分记忆，可缩小搜索范围'),
              h('div', { className: 'kode-memory-list-frame' },
                h('ul', { className: 'kode-agent-rows kode-memory-grid' },
                  ...memorySections(visibleFacts.slice(0, listCount), fact => renderFact(fact, false), host))),
              model.nodes.length > listCount && h(Button, { type:'button', variant:'outline', onClick: () => setListCount(n => n+60) },
                '加载更多')))))),
      h(MemoryRefPreview, {
        preview: refPreview,
        host,
        onClose: () => setRefPreview(null),
        onOpenFact: openRefInFacts,
      }))
  }
