  function PaMemoryPanel({
    profile,
    revisions,
    revertingRevisionId,
    conflict,
    busy,
    notice,
    onRetryConflict,
    onDismissConflict,
    onRevertRevision,
    onSaveTaste,
    onSaveDod,
    onDeleteEpisode,
    onClearEpisodes,
  }) {
    const [editingSlot, setEditingSlot] = useState(null)
    const [slotDraft, setSlotDraft] = useState('')
    const [addingDod, setAddingDod] = useState(false)
    const [editingDodId, setEditingDodId] = useState(null)
    const [dodTaskType, setDodTaskType] = useState('')
    const [dodRuleText, setDodRuleText] = useState('')
    const [confirmClearEpisodes, setConfirmClearEpisodes] = useState(false)

    const hasBtn = typeof Button !== 'undefined' && Boolean(Button)
    const hasInput = typeof Input !== 'undefined' && Boolean(Input)
    const paBtn = (variant, props, ...children) => (hasBtn
      ? h(Button, { type: 'button', size: 'sm', variant, ...props }, ...children)
      : h('button', { type: 'button', ...props }, ...children))
    const paTag = (tone, props, ...children) => (typeof KodeTag === 'function'
      ? h(KodeTag, { tone, size: 'xs', ...props }, ...children)
      : h('span', props, ...children))
    const paInput = props => (hasInput ? h(Input, props) : h('input', props))

    const profileVersion = Number.isInteger(profile?.version) ? profile.version : 0
    const [showEmpty, setShowEmpty] = useState(false)
    const tasteSlots = profile?.taste_slots ?? {}
    const ruleMeta = (meta, lock, undo) => h('div', { className: 'kode-pa-rule-meta', onClick: e => e.stopPropagation() },
      paTag('neutral', { className: 'kode-pa-source' }, meta?.source === 'auto' ? kodeT('自动沉淀') : meta?.source === 'approved' ? kodeT('审批') : kodeT('手动')),
      meta?.evidence && h('small', { title: meta.evidence }, String(meta.evidence).slice(0, 80)),
      meta?.updated_at_ms > 0 && h('small', null, new Date(meta.updated_at_ms).toLocaleDateString()),
      paBtn('ghost', { className: 'kode-pa-btn-txt', 'aria-pressed': Boolean(meta?.locked), disabled: busy, onClick: lock }, meta?.locked ? kodeT('解锁') : kodeT('锁定')),
      meta?.previous_value != null && paBtn('ghost', { className: 'kode-pa-btn-txt', disabled: busy, onClick: undo }, kodeT('撤销')))
    const dodRules = Array.isArray(profile?.dod_rules) ? profile.dod_rules : []
    const activeThreads = Array.isArray(profile?.active_threads) ? profile.active_threads : []
    const episodes = Array.isArray(profile?.episodes) ? profile.episodes : []
    const revisionList = Array.isArray(revisions) ? revisions : []

    const startEditSlot = key => {
      if (busy) return
      setEditingSlot(key)
      setSlotDraft(tasteSlots[key] ?? '')
    }
    const commitSlot = async key => {
      const ok = await onSaveTaste(key, slotDraft.trim())
      if (ok) setEditingSlot(null)
    }

    const startAddDod = () => {
      setEditingDodId(null)
      setDodTaskType('')
      setDodRuleText('')
      setAddingDod(true)
    }
    const startEditDod = row => {
      setAddingDod(false)
      setEditingDodId(row.id)
      setDodTaskType(row.task_type ?? '')
      setDodRuleText(row.rule ?? '')
    }
    const commitDod = async () => {
      const taskType = dodTaskType.trim()
      const rule = dodRuleText.trim()
      if (!taskType || !rule) return
      const next = editingDodId
        ? dodRules.map(row => row.id === editingDodId ? { ...row, task_type: taskType, rule, meta: { ...row.meta, source: 'manual' } } : row)
        : [...dodRules, { id: `dod-${Date.now()}`, task_type: taskType, rule }]
      const ok = await onSaveDod(next)
      if (ok) {
        setAddingDod(false)
        setEditingDodId(null)
        setDodTaskType('')
        setDodRuleText('')
      }
    }
    const removeDod = async id => {
      const next = dodRules.filter(row => row.id !== id)
      await onSaveDod(next)
    }

    return h('div', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('偏好与标准') },
      h('div', { className: 'kode-pa-tab-inner' },
        h('div', { className: 'kode-pa-pane-head' },
          h('div', { className: 'kode-pa-pane-title' },
            kodeT('偏好与标准'),
            paTag('version', { mono: true, className: 'kode-pa-version-tag', 'data-pa-profile-version': String(profileVersion) }, `v${profileVersion}`)),
          paBtn('outline', { className: 'kode-pa-btn-sec', onClick: () => openMemoryPage?.({ tab: 'facts' }) }, kodeT('查看共享记忆库')),
          h('span', { className: 'kode-pa-pane-sub' },
            revisionList.length > 0
              ? kodeT('{n} 条进化记录', { n: revisionList.length })
              : kodeT('跨设备同步'))),

        conflict && (typeof KodeBanner === 'function'
          ? h(KodeBanner, {
            tone: 'warning',
            role: 'alert',
            className: 'kode-pa-conflict-bar',
            'data-pa-conflict': 'memory',
            description: conflict.message,
            action: h('div', { className: 'kode-pa-conflict-actions' },
              paBtn('outline', {
                className: 'kode-pa-btn-sec',
                'data-pa-action': 'memory-conflict-retry',
                disabled: busy,
                onClick: () => void onRetryConflict?.(),
              }, kodeT('拉取最新并重试')),
              typeof KodeIconButton === 'function'
                ? h(KodeIconButton, {
                  icon: typeof IconCloseOutlineRegular !== 'undefined' ? IconCloseOutlineRegular : '×',
                  label: kodeT('关闭提示'),
                  size: 'xs',
                  onClick: () => onDismissConflict?.(),
                })
                : paBtn('ghost', { 'aria-label': kodeT('关闭提示'), onClick: () => onDismissConflict?.() }, '×')),
          })
          : h('div', { className: 'kode-pa-conflict-bar', role: 'alert', 'data-pa-conflict': 'memory' },
            h('span', { className: 'kode-pa-conflict-main' },
              h('span', { className: 'kode-pa-dot amber' }),
              h('span', null, conflict.message)),
            h('div', { className: 'kode-pa-conflict-actions' },
              paBtn('outline', {
                className: 'kode-pa-btn-sec',
                'data-pa-action': 'memory-conflict-retry',
                disabled: busy,
                onClick: () => void onRetryConflict?.(),
              }, kodeT('拉取最新并重试')),
              paBtn('ghost', {
                className: 'kode-pa-btn-txt',
                'aria-label': kodeT('关闭提示'),
                onClick: () => onDismissConflict?.(),
              }, '×')))),

        notice && (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, {
            tone: notice.tone === 'warn' ? 'warning' : 'info',
            text: notice.text,
            className: 'kode-pa-notice',
            style: { margin: 0, width: '100%' },
            role: 'status',
          })
          : h('div', { className: 'kode-pa-notice', style: { margin: 0, width: '100%' }, 'data-tone': notice.tone || 'info', role: 'status' },
            h('span', null, notice.text))),

        // Stage 3: Evolution Revisions & Metric Evaluation
        h('section', { className: 'kode-pa-sec', 'data-pa-section': 'revisions' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('进化版本与效果评估')}${revisionList.length > 0 ? ` (${revisionList.length})` : ''}`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('基线 vs 观测对比'))),
          revisionList.length > 0
            ? h('div', { className: 'kode-pa-rev-list' },
                ...revisionList.map(record => {
                  const lifecycle = resolvePaRevisionLifecycleMeta(record.lifecycle)
                  const delegationAudit = typeof extractPaPartnerDelegationAudit === 'function'
                    ? extractPaPartnerDelegationAudit(record)
                    : null
                  const hasMetrics = Boolean(record.baseline_metrics || record.observed_metrics)
                  const metrics = buildPaRevisionMetricRows(record.baseline_metrics, record.observed_metrics)
                  const isReverting = revertingRevisionId === record.revision_id
                  const canRevert = lifecycle.key !== 'reverted'
                  const baseSamples = Number(record.baseline_metrics?.sample_count)
                  const obsSamples = Number(record.observed_metrics?.sample_count)
                  return h('article', {
                    key: record.revision_id,
                    className: 'kode-pa-rev-card',
                    'data-pa-revision': record.revision_id,
                    'data-pa-revision-kind': record.kind || '',
                  },
                    h('div', { className: 'kode-pa-rev-head' },
                      h('div', { className: 'kode-pa-rev-title-wrap' },
                        h('span', { className: `kode-pa-dot ${delegationAudit ? 'accent' : lifecycle.dot}`.trim() }),
                        h('span', { className: 'kode-pa-rev-title' }, kodeT(resolvePaRevisionKindLabel(record.kind)) + (record.kind === 'pa-file' && record.payload?.name ? ' · ' + record.payload.name : '')),
                        paTag('version', { mono: true, className: 'kode-pa-version-tag' }, `v${record.version ?? 0}`),
                        delegationAudit?.targetPartner
                          ? paTag('kind', { className: 'kode-pa-hairline-tag', 'data-pa-delegation-target': delegationAudit.targetPartner }, `${kodeT('目标伙伴')} · ${delegationAudit.targetPartner}`)
                          : (record.scope_key && record.scope_key !== '*' && paTag('kind', { className: 'kode-pa-hairline-tag' }, record.scope_key)),
                        delegationAudit?.autoApplied && paTag('info', { className: 'kode-pa-hairline-tag is-nebula', 'data-pa-auto-applied': '1' }, kodeT('免批自动生效')),
                        paTag(lifecycle.key === 'validated' ? 'info' : lifecycle.key === 'reverted' ? 'neutral' : 'warning', { className: 'kode-pa-rev-lifecycle', 'data-state': lifecycle.key }, kodeT(lifecycle.label))),
                      h('div', { className: 'kode-pa-rev-head-right' },
                        h('span', { className: 'kode-pa-rev-time' }, paFormatTime(record.evaluated_at_ms || record.created_at_ms)),
                        canRevert && paBtn('outline', {
                          className: 'kode-pa-btn-sec',
                          'data-pa-revert-revision': record.revision_id,
                          disabled: busy || Boolean(revertingRevisionId),
                          onClick: () => void onRevertRevision?.(record.revision_id),
                        }, isReverting ? kodeT('回滚中…') : kodeT('一键回滚')))),
                    delegationAudit && (delegationAudit.reason || delegationAudit.diffs.length > 0) && h('div', { className: 'kode-pa-rev-audit', 'data-pa-delegation-audit': '1' },
                      delegationAudit.reason && h('div', { className: 'kode-pa-rev-audit-reason' }, `${kodeT('触发原因')}：${delegationAudit.reason}`),
                      delegationAudit.diffs.length > 0 && h('div', { className: 'kode-pa-rev-audit-diffs' },
                        ...delegationAudit.diffs.map(diff => h('div', { key: diff.key, className: 'kode-pa-rev-audit-row', 'data-pa-delegation-diff': diff.key },
                          h('span', { className: 'kode-pa-rev-audit-key' }, kodeT(diff.label)),
                          h('span', { className: 'kode-pa-rev-audit-val' },
                            diff.changed
                              ? h(React.Fragment, null,
                                  h('span', { className: 'kode-pa-rev-audit-before' }, diff.beforeText),
                                  h('span', { className: 'kode-pa-rev-audit-arrow', 'aria-hidden': true }, '→'),
                                  h('span', { className: 'kode-pa-rev-audit-after' }, diff.afterText))
                              : h('span', { className: 'kode-pa-rev-audit-after' }, diff.afterText)))))),
                    (!delegationAudit || hasMetrics) && h('div', { className: 'kode-pa-rev-metrics' },
                      ...metrics.map(metric => h('div', { key: metric.key, className: 'kode-pa-rev-metric' },
                        h('span', { className: 'kode-pa-rev-metric-label' }, kodeT(metric.label)),
                        h('span', { className: 'kode-pa-rev-metric-val' },
                          metric.obsText ? `${metric.baseText} → ${metric.obsText}` : metric.baseText),
                        h('span', { className: 'kode-pa-rev-metric-delta', 'data-trend': metric.trend },
                          metric.deltaText
                            ? (metric.deltaText === '持平' ? kodeT('持平') : metric.deltaText)
                            : (metric.obsText ? '' : kodeT('待观测')))))),
                    h('div', { className: 'kode-pa-rev-foot' },
                      h('span', null, record.revision_id),
                      (Number.isFinite(baseSamples) || Number.isFinite(obsSamples)) && h('span', null, [
                        Number.isFinite(baseSamples) ? kodeT('基线样本 {n}', { n: baseSamples }) : '',
                        Number.isFinite(obsSamples) ? kodeT('观测样本 {n}', { n: obsSamples }) : '',
                      ].filter(Boolean).join(' · '))))
                }))
            : h('div', { className: 'kode-pa-list-card' },
                typeof KodeEmptyState === 'function'
                  ? h(KodeEmptyState, { compact: true, description: kodeT('暂无进化版本记录，批准验证规则或路由修订提案后会在此追踪效果。') })
                  : h('div', { className: 'kode-pa-list-row' },
                    h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无进化版本记录，批准验证规则或路由修订提案后会在此追踪效果。'))))),

        // 8-slot Taste Profile
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('品位卡')} (${kodeT('8 槽位')})`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('点击单条可编辑'))),
          !Object.values(tasteSlots).some(Boolean) && !dodRules.length && h('p', { className: 'kode-pa-pane-sub' }, kodeT('使用中自动沉淀，无需手动填写')),
          paBtn('outline', { className: 'kode-pa-btn-sec', 'aria-expanded': showEmpty, onClick: () => setShowEmpty(!showEmpty) }, kodeT('手动补充偏好')),
          h('div', { className: 'kode-pa-taste-grid' },
            ...PA_TASTE_SLOT_META.map((slot, index) => {
              const value = tasteSlots[slot.key] ?? ''
              const meta = profile?.taste_meta?.[slot.key]
              if (!value && !showEmpty && !meta?.previous_value) return null
              const editing = editingSlot === slot.key
              return h('div', {
                key: slot.key,
                className: `kode-pa-taste-slot ${editing ? 'editing' : ''}`.trim(),
                'data-taste-slot': slot.key,
                onClick: () => { if (!editing) startEditSlot(slot.key) },
              },
                h('div', { className: 'kode-pa-ts-top' },
                  h('span', { className: 'kode-pa-ts-label' }, `${index + 1}. ${kodeT(slot.label)}`),
                  !editing && paBtn('ghost', {
                    className: 'kode-pa-sec-act',
                    disabled: busy,
                    onClick: event => { event.stopPropagation(); startEditSlot(slot.key) },
                  }, kodeT('编辑'))),
                !editing && (value || meta?.previous_value) && ruleMeta(meta,
                  () => onSaveTaste(slot.key, value, null, { ...meta, locked: !meta?.locked }),
                  () => onSaveTaste(slot.key, meta.previous_value)),
                editing
                  ? h(React.Fragment, null,
                      paInput({
                        type: 'text',
                        className: 'kode-pa-inline-input',
                        value: slotDraft,
                        placeholder: kodeT(slot.placeholder),
                        autoFocus: true,
                        onClick: event => event.stopPropagation(),
                        onChange: event => setSlotDraft(event.target.value),
                        onKeyDown: event => {
                          if (event.key === 'Enter') { event.preventDefault(); void commitSlot(slot.key) }
                          if (event.key === 'Escape') setEditingSlot(null)
                        },
                      }),
                      h('div', { className: 'kode-pa-inline-actions', onClick: event => event.stopPropagation() },
                        paBtn('ghost', { className: 'kode-pa-btn-txt', onClick: () => setEditingSlot(null) }, kodeT('取消')),
                        paBtn('primary', { className: 'kode-pa-btn-pri', disabled: busy, onClick: () => void commitSlot(slot.key) }, kodeT('保存'))))
                  : value
                    ? h('div', { className: 'kode-pa-ts-val' }, value)
                    : h('div', { className: 'kode-pa-ts-empty' }, kodeT('尚未设置')))
            }))),

        // DoD Verification Rules
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, kodeT('验证规则')),
            paBtn('ghost', { className: 'kode-pa-sec-act', disabled: busy, onClick: startAddDod }, kodeT('新增规则'))),
          h('div', { className: 'kode-pa-list-card' },
            (addingDod || editingDodId) && h('div', { className: 'kode-pa-dod-form' },
              paInput({
                type: 'text',
                className: 'kode-pa-inline-input',
                value: dodTaskType,
                placeholder: kodeT('任务类型（例如：ui、rust、test）'),
                onChange: event => setDodTaskType(event.target.value),
              }),
              paInput({
                type: 'text',
                className: 'kode-pa-inline-input',
                value: dodRuleText,
                placeholder: kodeT('验收规则说明'),
                onChange: event => setDodRuleText(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void commitDod() } },
              }),
              h('div', { className: 'kode-pa-inline-actions' },
                paBtn('ghost', { className: 'kode-pa-btn-txt', onClick: () => { setAddingDod(false); setEditingDodId(null) } }, kodeT('取消')),
                paBtn('primary', { className: 'kode-pa-btn-pri', disabled: busy || !dodTaskType.trim() || !dodRuleText.trim(), onClick: () => void commitDod() }, kodeT('保存')))),
            dodRules.length > 0
              ? dodRules.map(row => h('div', { key: row.id, className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-main' },
                    h('div', { className: 'kode-pa-lr-title' },
                      paTag('info', { className: 'kode-pa-kind-tag' }, row.task_type || kodeT('验证规则')),
                      h('span', null, row.rule)),
                    ruleMeta(row.meta,
                      () => onSaveDod(dodRules.map(r => r.id === row.id ? { ...r, meta: { ...r.meta, locked: !r.meta?.locked } } : r)),
                      () => row.meta.previous_value ? onSaveDod(dodRules.map(r => r.id === row.id ? { ...r, rule: row.meta.previous_value, meta: { ...r.meta, source: 'manual' } } : r)) : removeDod(row.id))),
                  h('div', { className: 'kode-pa-lr-right' },
                    paBtn('ghost', { className: 'kode-pa-btn-txt', disabled: busy, onClick: () => startEditDod(row) }, kodeT('编辑')),
                    paBtn('outline', { className: 'kode-pa-del-btn', disabled: busy, onClick: () => void removeDod(row.id) }, kodeT('删除')))))
              : typeof KodeEmptyState === 'function'
                ? h(KodeEmptyState, { compact: true, description: kodeT('暂无验证规则，点击右上角可添加。') })
                : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无验证规则，点击右上角可添加。'))))),

        // Activity history is collapsed: taste cards, DoD rules and evolution
        // metrics are the primary surface of this tab.
        h('details', { className: 'kode-pa-sec kode-pa-activity', 'data-pa-section': 'recent-activity' },
          h('summary', { className: 'kode-pa-sec-head' },
            h('span', null, kodeT('近期活动轨迹')),
            h('span', { className: 'kode-pa-pane-sub' }, String(activeThreads.length + episodes.length))),

          // Active Threads (shown when populated)
          activeThreads.length > 0 && h('section', { className: 'kode-pa-sec' },
            h('div', { className: 'kode-pa-sec-head' },
              h('span', null, `${kodeT('活跃主线')} (${activeThreads.length})`),
              h('span', { className: 'kode-pa-pane-sub' }, kodeT('自动汇总'))),
            h('div', { className: 'kode-pa-list-card' },
              ...activeThreads.map(thread => h('div', { key: thread.id, className: 'kode-pa-list-row' },
                h('div', { className: 'kode-pa-lr-main' },
                  h('div', { className: 'kode-pa-lr-title' },
                    h('span', { className: 'kode-pa-dot accent' }),
                    h('span', null, thread.summary || thread.workspace || thread.id)),
                  h('div', { className: 'kode-pa-lr-sub' },
                    [thread.workspace, thread.episode_ids?.length ? kodeT('{n} 条蒸馏记录', { n: thread.episode_ids.length }) : ''].filter(Boolean).join(' · '))),
                h('div', { className: 'kode-pa-lr-right' }, paFormatTime(thread.updated_at_ms)))))),

          // Recent Distilled Episodes
          h('section', { className: 'kode-pa-sec' },
            h('div', { className: 'kode-pa-sec-head' },
              h('span', null, `${kodeT('蒸馏记录')} (${episodes.length})`),
              episodes.length > 0 && !confirmClearEpisodes && paBtn('ghost', { className: 'kode-pa-sec-act', disabled: busy, onClick: () => {
                if (typeof KodeInlineConfirm === 'function') setConfirmClearEpisodes(true)
                else void onClearEpisodes()
              } }, kodeT('清空记录'))),
            confirmClearEpisodes && episodes.length > 0 && typeof KodeInlineConfirm === 'function' && h(KodeInlineConfirm, {
              label: kodeT('清空记录'),
              confirmText: kodeT('清空记录'),
              cancelText: kodeT('取消'),
              danger: true,
              compact: true,
              busy,
              onCancel: () => setConfirmClearEpisodes(false),
              onConfirm: () => { setConfirmClearEpisodes(false); void onClearEpisodes() },
            }),
            h('div', { className: 'kode-pa-list-card' },
              episodes.length > 0
                ? episodes.map(ep => h('div', { key: ep.id, className: 'kode-pa-list-row' },
                    h('div', { className: 'kode-pa-lr-main' },
                      h('div', { className: 'kode-pa-lr-title' },
                        paTag('info', { className: 'kode-pa-kind-tag' }, kodeT('蒸馏记录')),
                        h('span', null, ep.summary || ep.id)),
                      h('div', { className: 'kode-pa-lr-sub' },
                        [ep.workspace, ep.source, paFormatTime(ep.timestamp_ms)].filter(Boolean).join(' · '))),
                    h('div', { className: 'kode-pa-lr-right' },
                      paBtn('outline', {
                        className: 'kode-pa-del-btn',
                        disabled: busy,
                        onClick: () => void onDeleteEpisode(ep.id),
                      }, kodeT('忘掉这条')))))
                : typeof KodeEmptyState === 'function'
                  ? h(KodeEmptyState, { compact: true, description: kodeT('暂无蒸馏记录。') })
                  : h('div', { className: 'kode-pa-list-row' },
                    h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无蒸馏记录。'))))))))
  }

  function paReportMarkdown(markdown) {
    return markdown.replace(/^## 架构热点 architecture_smell$/gm, '## 架构热点')
      .replace(/^- (".*") · (\{.*\})$/gm, (line, text, json) => {
        try {
          const rule = JSON.parse(json)
          if (!rule.alter_ego_sop) return line
          return [
            '- **' + rule.trigger_scenario + '** · ' + text,
            '  - ' + rule.user_why,
            '  - ' + rule.target_file + ' · ' + rule.alter_ego_sop + ' (' + Math.round(rule.confidence * 100) + '%)',
          ].join('\n')
        } catch { return line }
      })
  }

  function PaAlterPanel({ refresh, section }) {
    const [reports, setReports] = useState(section === 'routines')
    const [config, setConfig] = useState(null)
    const [nameDraft, setNameDraft] = useState('')
    const [gitState, setGitState] = useState(null)
    const [gitDraft, setGitDraft] = useState(null)
    const [gitNotice, setGitNotice] = useState('')
    const [legacyMemoryHint, setLegacyMemoryHint] = useState(false)
    const [files, setFiles] = useState({})
    const [decisions, setDecisions] = useState(null)
    const [revisions, setRevisions] = useState([])
    const [items, setItems] = useState([])
    const [report, setReport] = useState(null)
    const [busy, setBusy] = useState('load')
    const [notice, setNotice] = useState('')
    const [hoveredAvatarId, setHoveredAvatarId] = useState(null)
    const [focusedAvatarId, setFocusedAvatarId] = useState(null)
    const library = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(true) : { loaded: true, avatars: [], error: '' }
    const updateFile = data => data?.name && setFiles(previous => ({ ...previous, [data.name]: data }))
    const patch = data => setConfig(previous => ({ ...previous, ...data, edited: true }))

    function syncConfigState(data) {
      setConfig(data)
      setNameDraft(data?.name ?? DEFAULT_PA_NAME)
      publishPaIdentityConfig(data)
    }

    function syncGitState(data) {
      setGitState(data)
      setGitDraft({
        inherit_memory_remote: Boolean(data?.inherit_memory_remote),
        remote: data?.remote ?? '',
        branch: data?.branch ?? 'kode-pa',
        auto_sync: Boolean(data?.auto_sync),
        auto_push: Boolean(data?.auto_push),
      })
    }

    async function perform(action, work) {
      setBusy(action)
      setNotice('')
      try {
        await work()
      } catch (error) {
        if (error.status === 409) {
          const latest = await paRequest('/config').catch(() => null)
          if (latest?.data) syncConfigState(latest.data)
          setNotice(kodeT('版本已变化，已自动刷新最新配置，请确认后重试'))
        } else {
          setNotice(paErrorMessage(error, kodeT))
        }
      } finally {
        setBusy('')
      }
    }

    async function load() {
      const [cfgRes, gitRes, legacyMemoryRes, decRes, revRes, ...protectedRes] = await Promise.all([
        paRequest('/config'),
        paRequest('/git').catch(() => null),
        paRequest('/files/MEMORY.md').catch(() => null),
        paRequest('/decisions').catch(() => null),
        paRequest('/revisions').catch(() => null),
        ...['AGENT.md', 'SOP.md'].map(fileName => paRequest('/files/' + fileName).catch(() => null)),
      ])
      syncConfigState(cfgRes.data)
      for (const res of protectedRes) if (res?.data) updateFile(res.data)
      if (gitRes?.data) syncGitState(gitRes.data)
      if (decRes?.data) setDecisions(decRes.data)
      if (Array.isArray(revRes?.data?.revisions)) setRevisions([...revRes.data.revisions].reverse())
      setLegacyMemoryHint(hasPaLegacyMemoryContent(legacyMemoryRes?.data?.content))
    }
    useEffect(() => { void perform('load', async () => { await load(); if (section === 'routines') await archive(false) }) }, [])

    async function handleOpenProtectedFile(fileName) {
      if (files[fileName]) return
      const res = await paRequest('/files/' + fileName).catch(() => null)
      if (res?.data) updateFile(res.data)
    }

    async function handlePolicyAction(policyId, policyAction) {
      await perform('policy-rule', async () => {
        await paRequest('/decisions', { method: 'POST', body: { action: policyAction, policy_id: policyId } })
        const decRes = await paRequest('/decisions').catch(() => null)
        if (decRes?.data) setDecisions(decRes.data)
        setNotice(kodeT('策略已保存'))
        void refresh()
      })
    }

    async function handleRevertRevision(revisionId) {
      await perform('revert-rev', async () => {
        await paRequest('/revisions/' + encodeURIComponent(revisionId) + '/revert', { method: 'POST' })
        const revRes = await paRequest('/revisions').catch(() => null)
        if (Array.isArray(revRes?.data?.revisions)) setRevisions([...revRes.data.revisions].reverse())
        setNotice(kodeT('已回滚进化版本 {id}。', { id: revisionId }))
        void refresh()
      })
    }

    async function saveIdentity(overrides = {}) {
      const body = buildPaIdentityUpdate(config, {
        name: overrides.name !== undefined ? overrides.name : nameDraft,
        avatar: overrides.avatar !== undefined ? overrides.avatar : (config?.avatar ?? null),
      })
      const { data } = await paRequest('/config', { method: 'PUT', body })
      syncConfigState(data)
      setNotice(kodeT('替身形象已保存'))
      void refresh()
    }

    async function saveGit() {
      setGitNotice('')
      const body = buildPaGitUpdate(gitDraft)
      const { data } = await paRequest('/git', { method: 'PUT', body })
      syncGitState(data)
      setGitNotice(kodeT('Git 设置已保存'))
    }

    async function syncGitNow() {
      setGitNotice('')
      const { data } = await paRequest('/git/sync', { method: 'POST', body: {} })
      syncGitState(data)
      setGitNotice(data?.last_error ? kodeT('同步完成但存在提示：{error}', { error: data.last_error }) : kodeT('Git 同步已完成'))
      void refresh()
    }

    async function savePolicy() {
      const { reflection_enabled, reflection_cron, default_autonomy_cap = 'alter_ego', architecture_smell_fix_threshold, version } = config
      const { data } = await paRequest('/config', { method: 'PUT', body: {
        reflection_enabled, reflection_cron, default_autonomy_cap, proxy_enabled: config.proxy_enabled,
        auto_drive_level: default_autonomy_cap === 'observe' ? 'observe_only' : 'l1_safe',
        architecture_smell_fix_threshold: Number(architecture_smell_fix_threshold), expected_version: version,
      } })
      syncConfigState(data)
      setNotice(kodeT('策略已保存'))
    }

    async function saveFile() {
      if (name !== 'AGENT.md' && name !== 'SOP.md') return
      const { data } = await paRequest('/files/' + name, { method: 'PUT', body: {
        content: file.content, expected_sha256: file.sha256, expected_version: file.version,
      } })
      updateFile(data)
      setNotice(kodeT('已保存并热同步至在线 PA'))
      void refresh()
    }

    async function showDate(date) {
      setReport((await paRequest('/reflections/' + date)).data)
    }
    async function archive(run) {
      const latest = run ? (await paRequest('/reflections/run', { method: 'POST', body: {} })).data : null
      if (latest) {
        setReport(latest)
        void refresh()
        // A run can advance the config version and rewrite SOP.md. Retain local edits.
        const { data: next } = await paRequest('/config')
        if (!config?.edited) syncConfigState(next)
        if (files['SOP.md'] && !files['SOP.md'].edited) updateFile((await paRequest('/files/SOP.md')).data)
      }
      const { data } = await paRequest('/reflections')
      setItems(data.items)
      const date = data.items[0]?.date
      if (!date) setReport(null)
      else if (date !== latest?.date) await showDate(date)
    }

    const hasBtn = typeof Button !== 'undefined' && Boolean(Button)
    const hasInput = typeof Input !== 'undefined' && Boolean(Input)
    const renderBtn = (variant, props, ...children) => (hasBtn
      ? h(Button, { type: 'button', size: 'sm', variant, ...props }, ...children)
      : h('button', { type: 'button', ...props }, ...children))
    const renderInput = props => (hasInput ? h(Input, props) : h('input', props))
    const tab = (label, selected, onClick) => h('button', {
      key: label, type: 'button', role: 'tab', className: 'kode-pa-tab', disabled: !!busy,
      'aria-selected': selected, onClick,
    }, label)
    const action = (label, key, work, variant = 'pri') => renderBtn(
      variant === 'sec' ? 'outline' : 'primary',
      { className: variant === 'sec' ? 'kode-pa-btn-sec' : 'kode-pa-btn-pri', disabled: !!busy, onClick: () => perform(key, work) },
      busy === key ? kodeT('处理中…') : kodeT(label),
    )
    const field = (label, control) => h('label', null, kodeT(label), control)
    const input = (key, type) => renderInput({
      className: 'kode-pa-inline-input', type, min: type === 'number' ? 1 : undefined,
      value: config[key] ?? (type === 'number' ? 2 : ''), onChange: event => patch({ [key]: event.target.value }),
    })
    const time = ms => ms ? new Date(ms).toLocaleString() : '—'
    const currentAvatar = config?.avatar ?? null
    const resolvedCurrentAvatarId = (typeof findAvatarArtwork === 'function'
      ? findAvatarArtwork(library.avatars, currentAvatar)
      : library.avatars?.find?.(row => row.id === currentAvatar || row.aliases?.includes(currentAvatar)))?.id ?? currentAvatar
    const openPersonalization = () => {
      try {
        if (typeof openSettings === 'function' && avatarContext?.slots) {
          openSettings(avatarContext.slots, 'kode-personalization')
        }
      } catch { /* ignore */ }
    }
    return h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('替身') },
      h('div', { className: 'kode-pa-tab-inner kode-pa-alter' },
        typeof KodeSegmentedChoice === 'function'
          ? h(KodeSegmentedChoice, {
            label: kodeT('替身'),
            size: 'sm',
            value: reports ? 'reports' : 'config',
            disabled: !!busy,
            options: [
              { value: 'config', label: kodeT('替身准则与配置') },
              { value: 'reports', label: kodeT('每日深度复盘') },
            ],
            onChange: next => {
              if (next === 'reports') { setReports(true); void perform('archive', () => archive(false)) }
              else { setReports(false); setNotice('') }
            },
          })
          : h('nav', { className: 'kode-pa-tabs', role: 'tablist' },
            tab(kodeT('替身准则与配置'), !reports, () => { setReports(false); setNotice('') }),
            tab(kodeT('每日深度复盘'), reports, () => { setReports(true); void perform('archive', () => archive(false)) })),
        notice && (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'info', text: notice, className: 'kode-pa-notice', role: 'status', style: { width: '100%', maxWidth: 'none', margin: 0 } })
          : h('div', { className: 'kode-pa-notice', role: 'status', style: { width: '100%', maxWidth: 'none', margin: 0 } }, notice)),
        !reports && (!section || section === 'appearance') && config && h('fieldset', { className: 'kode-pa-section', 'data-pa-section': 'identity', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('div', null,
              h('div', { className: 'kode-pa-pane-title' }, kodeT('替身形象')),
              h('div', { className: 'kode-pa-pane-sub' }, kodeT('自定义名称与头像将即时同步到侧边栏置顶卡与对话视图'))),
            action('保存形象', 'identity', () => saveIdentity())),
          h('div', { className: 'kode-pa-identity-row' },
            h(PaAvatar, { avatar: currentAvatar, size: 48, preview: true, orb: true }),
            h('label', { className: 'kode-pa-identity-name-field' },
              h('span', { className: 'kode-pa-identity-label' }, kodeT('替身名称')),
              renderInput({
                className: 'kode-pa-inline-input',
                type: 'text',
                maxLength: 80,
                placeholder: DEFAULT_PA_NAME,
                'aria-label': kodeT('替身名称'),
                value: nameDraft,
                onChange: event => setNameDraft(event.target.value),
              }),
              h('span', { className: 'kode-pa-identity-hint' }, kodeT('1–80 字符，留空保存将恢复默认名称 Kira')))),
          h('div', { className: 'kode-avatar-grid kode-bot-avatar-grid kode-pa-avatar-grid', 'aria-label': kodeT('替身头像选择') },
            h('button', {
              type: 'button',
              className: 'kode-avatar-choice',
              'aria-pressed': !currentAvatar,
              disabled: !!busy,
              onClick: () => void perform('identity', () => saveIdentity({ avatar: null })),
            },
              h(PaAvatar, { avatar: null, size: 36, orb: true }),
              h('span', { className: 'kode-avatar-caption' }, kodeT('默认星芒图标'))),
            ...library.avatars.map(avatar => h('button', {
              type: 'button',
              key: avatar.id,
              className: 'kode-avatar-choice',
              'aria-pressed': resolvedCurrentAvatarId === avatar.id,
              disabled: !!busy,
              title: avatar.name,
              onMouseEnter: () => setHoveredAvatarId(avatar.id),
              onMouseLeave: () => setHoveredAvatarId(prev => prev === avatar.id ? null : prev),
              onFocus: () => setFocusedAvatarId(avatar.id),
              onBlur: () => setFocusedAvatarId(prev => prev === avatar.id ? null : prev),
              onClick: () => void perform('identity', () => saveIdentity({ avatar: avatar.id })),
            },
              typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar)
                ? h(AgentAvatar, { profile: { type: 'custom', avatar }, host: 'local', size: 36, preview: Boolean(resolvedCurrentAvatarId === avatar.id || hoveredAvatarId === avatar.id || focusedAvatarId === avatar.id) })
                : h(PaAvatar, { avatar: avatar.id, size: 36, orb: true }),
              h('span', { className: 'kode-avatar-caption' }, h('span', null, avatar.name))))),
          h('div', { className: 'kode-pa-avatar-actions' },
            renderBtn('outline', { className: 'kode-pa-btn-sec', disabled: !!busy, onClick: openPersonalization }, kodeT('前往个性化创建头像 ↗')),
            typeof loadAvatars === 'function' && renderBtn('ghost', {
              className: 'kode-pa-btn-txt', disabled: !!busy,
              onClick: () => void loadAvatars(true),
            }, kodeT('刷新头像库')))),
        !reports && (!section || section === 'advanced') && gitDraft && h('fieldset', { className: 'kode-pa-section', 'data-pa-section': 'git-sync', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('div', null,
              h('div', { className: 'kode-pa-pane-title' }, kodeT('Git 版本同步')),
              h('div', { className: 'kode-pa-pane-sub' }, formatPaGitStatusSummary(gitState, kodeT))),
            renderBtn('primary', {
              className: 'kode-pa-btn-pri',
              'data-pa-action': 'git-sync-now',
              disabled: !!busy || gitState?.backup_pa === false,
              onClick: () => void perform('git-sync', syncGitNow),
            }, busy === 'git-sync' ? kodeT('同步中…') : kodeT('立即同步'))),
          (() => {
            const openGitBtn = renderBtn('outline', { className: 'kode-pa-btn-sec', onClick: () => openMemoryPage?.({ gitSettings: true }) }, kodeT('打开共享记忆设置'))
            return typeof KodeBanner === 'function'
              ? h(KodeBanner, {
                tone: 'info',
                className: 'kode-pa-git-hint-row',
                description: kodeT('同步开关已归口至共享记忆 → Git 设置'),
                action: openGitBtn,
              })
              : h('div', { className: 'kode-pa-git-hint-row' }, kodeT('同步开关已归口至共享记忆 → Git 设置'), openGitBtn)
          })(),
          gitNotice && (typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, { tone: 'info', text: gitNotice, className: 'kode-pa-git-hint-row', role: 'status' })
            : h('div', { className: 'kode-pa-git-hint-row', role: 'status' }, gitNotice)),
          gitState?.last_error && (typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, { tone: 'warning', text: kodeT('最近同步提示：{error}', { error: gitState.last_error }), className: 'kode-pa-git-error', role: 'status' })
            : h('div', { className: 'kode-pa-git-error', role: 'status' },
              kodeT('最近同步提示：{error}', { error: gitState.last_error })))),
        !reports && (!section || section === 'delegation' || section === 'routines') && config && h('fieldset', { className: 'kode-pa-section', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('span', { className: 'kode-pa-pane-sub' }, config.home_dir),
            action('保存策略', 'policy', savePolicy)),
          h('div', { className: 'kode-pa-policy' },
            field(decisionCopy('启用 PA 代决策'), h(Switch, {
              label: decisionCopy('启用 PA 代决策'),
              checked: !!config.proxy_enabled,
              disabled: !!busy,
              onChange: proxy_enabled => patch({ proxy_enabled }),
            })),
            field(decisionCopy('自主级别上限'), h(KodeSelect, {
              label: decisionCopy('自主级别上限'),
              showLabel: false,
              variant: 'pill',
              align: 'end',
              value: config.default_autonomy_cap || 'alter_ego',
              disabled: !!busy,
              options: [
                { value: 'observe', label: decisionCopy('观察模式 · 仅记录') },
                { value: 'L2', label: decisionCopy('L2 · PA 预审，由你拍板') },
                { value: 'L1', label: decisionCopy('L1 · 命中已授权策略时自动代批') },
                { value: 'alter_ego', label: kodeT('主动托管（默认）') },
              ],
              onChange: default_autonomy_cap => patch({ default_autonomy_cap }),
            })),
            config.default_autonomy_cap === 'alter_ego' && h('p', { className: 'kode-pa-pane-sub' },
              kodeT('在安全边界内，PA 结合跨项目记忆与上下文代你答复伙伴。每次决定都有回执，你可随时推翻。')),
            field('每日自动复盘', h(Switch, {
              label: kodeT('每日自动复盘'),
              checked: Boolean(config.reflection_enabled),
              disabled: !!busy,
              onChange: reflection_enabled => patch({ reflection_enabled }),
            })),
            field('复盘 Cron', input('reflection_cron', 'text')),
            field('架构告警阈值（次）', input('architecture_smell_fix_threshold', 'number')))),
        !reports && (!section || section === 'identity' || section === 'delegation') && typeof PaGovernanceLedger === 'function' && h(PaGovernanceLedger, {
          files,
          revisions,
          policies: Array.isArray(decisions?.policies) ? decisions.policies : [],
          busy: !!busy,
          onOpenFile: handleOpenProtectedFile,
          onPolicyAction: handlePolicyAction,
          onRevertRevision: handleRevertRevision,
        }),
        !reports && legacyMemoryHint && h('div', { className: 'kode-pa-git-hint-row', role: 'status', 'data-pa-legacy-memory': 'readonly' },
          typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, { tone: 'info', text: kodeT('旧的 PA 记忆索引不再提供编辑，请将其内容迁入共享记忆。') })
            : kodeT('旧的 PA 记忆索引不再提供编辑，请将其内容迁入共享记忆。')),
        !reports && !config && action('重新连接', 'load', load),
        reports && h('div', { className: 'kode-pa-section' },
          h('div', { className: 'kode-pa-pane-head' },
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('最近复盘') + ' · ' + time(items[0]?.generated_at_ms ?? config?.last_reflection_at_ms)),
            action('立即深度复盘', 'run', () => archive(true))),
          !busy && !items.length && !notice && (typeof KodeEmptyState === 'function'
            ? h(KodeEmptyState, { compact: true, description: kodeT('暂无复盘记录') })
            : kodeT('暂无复盘记录')),
          h('div', { className: 'kode-pa-reports' },
            h('aside', null, ...items.map(item => h('button', {
              type: 'button', key: item.date, disabled: !!busy, 'aria-current': report?.date === item.date,
              onClick: () => perform('date', () => showDate(item.date)),
            }, h('strong', null, item.date), h('span', null, item.summary),
            h('small', null, kodeT('架构隐患') + ' ' + item.architecture_smells_count + ' · SOP +' + item.sop_updates_count),
            h('small', null, kodeT('有效 Token') + ' ' + item.total_effective_tokens + ' / ' + kodeT('返工浪费') + ' ' + item.rework_wasted_tokens)))),
            report && h(PanelMarkdown, { text: paReportMarkdown(report.markdown), className: 'kode-pa-report' })))))
  }
