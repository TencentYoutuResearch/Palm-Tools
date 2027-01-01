  function paPendingTotal(state) {
    const proposals = Number(state?.pending_proposals_count ?? 0)
    return Number.isFinite(proposals) ? Math.max(0, proposals) : 0
  }

  function paOfflineQueueCount(state) {
    const n = Number(state?.pending_inbox_count)
    return Number.isFinite(n) ? Math.max(0, n) : 0
  }

  function isSessionPaPrivate(profile, sessionId, aliases) {
    if (!sessionId || !Array.isArray(profile?.private_scopes)) return false
    const ids = new Set([String(sessionId)])
    if (Array.isArray(aliases)) {
      for (const alias of aliases) {
        if (alias != null && String(alias).trim()) ids.add(String(alias).trim())
      }
    }
    return profile.private_scopes.some(scope =>
      scope && scope.scope_kind === 'session' && ids.has(String(scope.scope_id ?? '')) && Boolean(scope.pa_private))
  }

  function buildPrivateScopeUpdate(profile, sessionId, paPrivate, aliases) {
    const primary = String(sessionId)
    const scopes = [{ scope_kind: 'session', scope_id: primary, pa_private: Boolean(paPrivate) }]
    if (!paPrivate && Array.isArray(aliases) && Array.isArray(profile?.private_scopes)) {
      const aliasSet = new Set(aliases.map(id => String(id ?? '').trim()).filter(id => id && id !== primary))
      for (const scope of profile.private_scopes) {
        const id = String(scope?.scope_id ?? '')
        if (scope?.scope_kind === 'session' && scope.pa_private && aliasSet.has(id)) {
          aliasSet.delete(id)
          scopes.push({ scope_kind: 'session', scope_id: id, pa_private: false })
        }
      }
    }
    return {
      expected_version: profile?.version ?? 0,
      private_scopes: scopes,
    }
  }

  function paInboxReviewCount(state, localTasks) {
    const ids = new Set(state?.snapshot?.pending_proposals ?? [])
    const local = new Set((localTasks ?? []).map(task => task.id))
    for (const id of ids) local.delete(id)
    return paPendingTotal(state) + local.size
  }

  function isPaReflection(row) {
    const proposal = row.payload?.proposal ?? row.payload
    return row.id?.startsWith('task-pa-') &&
      ['architecture_smell', 'verification_dod'].includes(row.category ?? proposal?.category) &&
      Array.isArray(proposal?.evidence?.commits)
  }

  function paInboxGroups(proposals, tasks) {
    const primary = []
    const reflections = []
    for (const row of [...proposals, ...tasks]) {
      const group = isPaReflection(row) ? reflections : primary
      group.push(row)
    }
    return { primary, reflections }
  }

  function buildTasteSlotUpdate(profile, slotKey, value) {
    const text = String(value ?? '').trim()
    return {
      expected_version: profile?.version ?? 0,
      taste_slots: { [slotKey]: text },
    }
  }

  function buildDodRulesUpdate(profile, rules) {
    return {
      expected_version: profile?.version ?? 0,
      dod_rules: rules.map(row => ({
        id: String(row.id ?? '').trim(),
        task_type: String(row.task_type ?? '').trim(),
        rule: String(row.rule ?? '').trim(),
        ...(row.meta ? { meta: row.meta } : {}),
      })),
    }
  }

  function paReviewPayload(action, version) {
    return Number.isInteger(version) ? { action, expected_version: version } : { action }
  }

  function proposalDisplayTitle(proposal) {
    const p = proposal?.payload
    return p?.title || p?.proposal?.title || p?.summary || proposal?.title || (proposal?.category === 'architecture_smell' ? kodeT('架构重构提案') : proposal?.category) || proposal?.id || ''
  }

  function proposalDisplayDesc(proposal) {
    const p = proposal?.payload
    const evidence = p?.proposal?.evidence ?? p?.evidence ?? proposal?.evidence
    if (evidence?.category === 'architecture_smell' && Array.isArray(evidence.commits)) {
      return [evidence.diagnosis, ...evidence.commits.map(item => item.subject)].filter(Boolean).join(' · ')
    }
    const summary = Array.isArray(evidence) ? evidence.map(item => item?.summary || item?.ref || '').filter(Boolean).join(' · ') : evidence?.summary || (typeof evidence === 'string' ? evidence : '')
    return [p?.impact || p?.proposal?.impact || p?.description || proposal?.detail, summary].filter(Boolean).join(' · ')
  }

  function resolvePaProposalCategoryBadge(proposal) {
    const p = proposal?.payload
    const action = p?.evolution_action || p?.proposal?.evolution_action || proposal?.evolution_action || ''
    if (action && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, action)) {
      return { key: action, label: PA_EVOLUTION_CATEGORY_LABELS[action], isEvolution: true }
    }
    const innerCat = typeof p?.proposal?.category === 'string' ? p.proposal.category.trim() : ''
    const cat = typeof proposal?.category === 'string' && proposal.category.trim() ? proposal.category.trim() : innerCat
    if (cat && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, cat)) {
      return { key: cat, label: PA_EVOLUTION_CATEGORY_LABELS[cat], isEvolution: true }
    }
    return cat ? { key: cat, label: cat, isEvolution: false } : null
  }

  function formatPaEvalMetricValue(kind, value) {
    const num = Number(value)
    if (!Number.isFinite(num)) return '—'
    if (kind === 'tokens') {
      if (Math.abs(num) >= 1000) return `${(num / 1000).toFixed(1)}k`
      return String(Math.round(num))
    }
    return `${(num * 100).toFixed(1)}%`
  }

  function buildPaRevisionMetricRows(baseline, observed) {
    const defs = [
      { key: 'rework_rate', label: '返工率', kind: 'rate', lowerBetter: true },
      { key: 'first_pass_approval_rate', label: '首次通过率', kind: 'rate', lowerBetter: false },
      { key: 'user_correction_rate', label: '用户纠正率', kind: 'rate', lowerBetter: true },
      { key: 'effective_tokens_per_resolved', label: '每结案有效 Token', kind: 'tokens', lowerBetter: true },
    ]
    return defs.map(def => {
      const hasBase = baseline && Number.isFinite(Number(baseline[def.key]))
      const hasObs = observed && Number.isFinite(Number(observed[def.key]))
      const baseNum = hasBase ? Number(baseline[def.key]) : null
      const obsNum = hasObs ? Number(observed[def.key]) : null
      const baseText = hasBase ? formatPaEvalMetricValue(def.kind, baseNum) : '—'
      const obsText = hasObs ? formatPaEvalMetricValue(def.kind, obsNum) : null
      let deltaText = ''
      let trend = 'neutral'
      if (hasBase && hasObs) {
        const diff = obsNum - baseNum
        const eps = def.kind === 'tokens' ? 1 : 0.0005
        if (Math.abs(diff) >= eps) {
          const improved = def.lowerBetter ? diff < 0 : diff > 0
          trend = improved ? 'improved' : 'regressed'
          const sign = diff > 0 ? '+' : '-'
          deltaText = `${sign}${formatPaEvalMetricValue(def.kind, Math.abs(diff))}`
        } else {
          deltaText = '持平'
        }
      }
      return {
        key: def.key,
        label: def.label,
        baseText,
        obsText,
        deltaText,
        trend,
      }
    })
  }

  function resolvePaRevisionLifecycleMeta(lifecycle) {
    const key = String(lifecycle ?? 'trial').toLowerCase()
    if (key === 'validated') return { key: 'validated', label: '已验证 · Validated', dot: 'accent' }
    if (key === 'reverted') return { key: 'reverted', label: '已回滚 · Reverted', dot: 'offline' }
    return { key: 'trial', label: '试用评估 · Trial', dot: 'amber' }
  }

  function resolvePaRevisionKindLabel(kind) {
    const raw = String(kind ?? '').trim()
    if (raw === 'pa-file') return '替身档案'
    if (raw === 'pa-dod' || raw === 'verification_dod') return '验证规则'
    if (raw === 'delegation-roles' || raw === 'delegation_route_revision') return '路由规则'
    if (raw === 'partner_delegation' || raw === 'delegation_role') return '伙伴委派更新'
    if (raw === 'mind_bootstrap' || raw === 'mind_distill') return '替身心智沉淀'
    if (/^(?:pa[-_:])?(?:file[-_:])?agent(?:\.md)?$/i.test(raw)) return '替身准则 · AGENT.md'
    if (/^(?:pa[-_:])?(?:file[-_:])?sop(?:\.md)?$/i.test(raw)) return '操作流程 · SOP.md'
    return raw || '进化配置'
  }

  function isPaPartnerDelegationRevision(record) {
    const raw = String(record?.kind ?? '').trim()
    return raw === 'partner_delegation' || raw === 'delegation_role'
  }

  function formatPaDelegationValue(value, kind) {
    if (value === undefined || value === null || value === '') return ''
    if (kind === 'enabled') {
      if (typeof value === 'boolean') return value ? kodeT('已启用') : kodeT('已停用')
      return String(value)
    }
    if (Array.isArray(value)) {
      const items = value
        .map(item => {
          if (item == null) return ''
          if (typeof item === 'string' || typeof item === 'number') return String(item).trim()
          if (typeof item === 'object') {
            return String(item.name || item.role || item.id || item.rule || item.summary || item.pattern || JSON.stringify(item)).trim()
          }
          return String(item).trim()
        })
        .filter(Boolean)
      return items.length > 0 ? items.slice(0, 4).join(', ') + (items.length > 4 ? ` (+${items.length - 4})` : '') : ''
    }
    if (typeof value === 'object') {
      return String(value.summary || value.rule || value.mode || value.name || JSON.stringify(value)).trim()
    }
    return String(value).trim()
  }

  function extractPaPartnerDelegationAudit(record) {
    if (!isPaPartnerDelegationRevision(record)) return null
    const payload = record?.payload && typeof record.payload === 'object' ? record.payload : {}
    const before = (record?.prior_value && typeof record.prior_value === 'object' ? record.prior_value : null)
      || (record?.before_snapshot && typeof record.before_snapshot === 'object' ? record.before_snapshot : null)
      || (payload?.before && typeof payload.before === 'object' ? payload.before : null)
      || {}
    const after = (record?.after_snapshot && typeof record.after_snapshot === 'object' ? record.after_snapshot : null)
      || (payload?.after && typeof payload.after === 'object' ? payload.after : null)
      || payload
    const scopeKey = typeof record?.scope_key === 'string' && record.scope_key.trim() && record.scope_key.trim() !== '*'
      ? record.scope_key.trim()
      : ''
    const targetPartner = String(
      record?.target_bot_name
      || payload?.bot_name
      || payload?.target_bot_name
      || after?.bot_name
      || scopeKey
      || record?.target_bot_id
      || payload?.bot_id
      || payload?.target_bot_id
      || ''
    ).trim()
    const reason = String(record?.reason ?? payload?.reason ?? after?.reason ?? '').trim()
    const autoApplied = record?.requires_approval !== true
    const fields = [
      {
        key: 'mode',
        label: '委派模式',
        beforeVal: before.mode ?? before.delegation_mode ?? before.dispatch_mode,
        afterVal: after.mode ?? after.delegation_mode ?? after.dispatch_mode,
      },
      {
        key: 'enabled',
        label: '启用状态',
        beforeVal: before.enabled ?? before.active,
        afterVal: after.enabled ?? after.active,
      },
      {
        key: 'roleIds',
        label: '角色绑定',
        beforeVal: before.roleIds ?? before.role_ids ?? before.roles,
        afterVal: after.roleIds ?? after.role_ids ?? after.roles,
      },
      {
        key: 'routes',
        label: '路由规则',
        beforeVal: before.routes ?? before.routing_rules ?? before.keywords ?? before.rule ?? before.summary ?? before.prompt,
        afterVal: after.routes ?? after.routing_rules ?? after.keywords ?? after.rule ?? after.summary ?? after.prompt,
      },
    ]
    const diffs = []
    for (const f of fields) {
      const beforeText = formatPaDelegationValue(f.beforeVal, f.key)
      const afterText = formatPaDelegationValue(f.afterVal, f.key)
      if (!beforeText && !afterText) continue
      diffs.push({
        key: f.key,
        label: f.label,
        beforeText: beforeText || kodeT('未设置'),
        afterText: afterText || kodeT('未设置'),
        changed: beforeText !== afterText,
      })
    }
    return { targetPartner, reason, autoApplied, diffs }
  }

  function extractPaProposalPatchPreview(proposal) {
    const outer = proposal?.payload && typeof proposal.payload === 'object' ? proposal.payload : {}
    const inner = outer?.proposal && typeof outer.proposal === 'object' ? outer.proposal : outer
    const category = String(proposal?.category || inner?.category || '').trim()
    const config = inner?.config ?? outer?.config
    const configMode = inner?.config_mode ?? outer?.config_mode
    const modeLabel = configMode === 'replace' ? '替换' : configMode === 'merge' ? '合并' : ''

    if (category === 'evolution_revert_or_tune' || inner?.revision_id) {
      const evidence = inner?.evidence && typeof inner.evidence === 'object' ? inner.evidence : {}
      const rows = []
      if (inner?.revision_id) rows.push({ key: 'revision', value: String(inner.revision_id) })
      if (evidence.baseline_metrics || evidence.observed_metrics) {
        const metrics = buildPaRevisionMetricRows(evidence.baseline_metrics, evidence.observed_metrics)
        for (const m of metrics.slice(0, 3)) {
          rows.push({
            key: m.label,
            value: m.obsText ? `${m.baseText} → ${m.obsText}${m.deltaText ? ` (${m.deltaText})` : ''}` : m.baseText,
          })
        }
      }
      return rows.length > 0 ? { title: '进化版本回滚 / 调优预览', modeLabel: '', rows, overflow: 0 } : null
    }

    if (config !== undefined && config !== null) {
      const rows = []
      let overflow = 0
      if (Array.isArray(config)) {
        const limit = 5
        overflow = Math.max(0, config.length - limit)
        for (const item of config.slice(0, limit)) {
          if (item && typeof item === 'object') {
            if (category === 'verification_dod' || item.rule || item.task_type) {
              rows.push({
                key: String(item.task_type || item.id || 'rule'),
                value: String(item.rule || item.description || JSON.stringify(item)),
              })
            } else if (category === 'delegation_route_revision' || item.role || item.bot_id || item.keywords) {
              const parts = [
                item.bot_id ? kodeT('伙伴 {id}', { id: item.bot_id }) : '',
                item.model ? kodeT('模型 {model}', { model: item.model }) : '',
                item.description || item.summary || item.prompt || (Array.isArray(item.keywords) ? item.keywords.join(', ') : ''),
              ].filter(Boolean)
              rows.push({
                key: String(item.name || item.id || item.role || 'route'),
                value: parts.join(' · ') || JSON.stringify(item),
              })
            } else {
              const label = String(item.id || item.name || item.key || item.task_type || 'item')
              const summary = item.rule || item.value || item.description || item.summary || JSON.stringify(item)
              rows.push({ key: label, value: String(summary) })
            }
          } else {
            rows.push({ key: 'item', value: String(item) })
          }
        }
      } else if (typeof config === 'object') {
        const entries = Object.entries(config)
        const limit = 6
        overflow = Math.max(0, entries.length - limit)
        for (const [k, v] of entries.slice(0, limit)) {
          rows.push({ key: k, value: typeof v === 'string' ? v : JSON.stringify(v) })
        }
      } else {
        rows.push({ key: 'config', value: String(config) })
      }
      const title = category === 'verification_dod'
        ? '验证规则补丁预览'
        : category === 'delegation_route_revision'
          ? '路由规则补丁预览'
          : '配置补丁预览'
      return rows.length > 0 ? { title, modeLabel: modeLabel || '合并', rows, overflow } : null
    }

    const evolution = inner?.evolution && typeof inner.evolution === 'object' ? inner.evolution : null
    if (evolution) {
      const rows = []
      if (evolution.evolution_action || evolution.action) rows.push({ key: 'action', value: String(evolution.evolution_action || evolution.action) })
      if (['create_partner', 'equip_partner', 'archive_partner'].includes(evolution.evolution_action)) {
        rows.push({ key: 'approval', value: inner.risk === 'high' ? 'L3' : 'L2' })
        for (const key of ['gap_reason', 'allow_overlap', 'bot_ids', 'backend_key', 'reasoning_effort', 'persona', 'system_prompt',
          'permission_ceiling', 'outbound', 'delegation', 'workspaces', 'skills', 'schedules', 'add_workspaces', 'remove_workspaces',
          'add_skills', 'remove_skills', 'upsert_schedules', 'remove_schedules']) {
          const value = evolution[key]
          if (value != null) rows.push({ key, value: typeof value === 'string' ? value : JSON.stringify(value) })
        }
      }
      if (evolution.bot_id || evolution.name) rows.push({ key: 'partner', value: String(evolution.name || evolution.bot_id) })
      if (evolution.model) rows.push({ key: 'model', value: String(evolution.model) })
      if (evolution.tagline || evolution.summary) rows.push({ key: 'summary', value: String(evolution.tagline || evolution.summary) })
      if (Array.isArray(evolution.entries) && evolution.entries.length > 0) {
        rows.push({ key: 'memory', value: String(evolution.entries[0]?.content || evolution.entries[0] || '') })
      }
      return rows.length > 0 ? { title: '伙伴进化补丁预览', modeLabel: '', rows, overflow: 0 } : null
    }

    return null
  }

  function shouldPaAutoScrollToBottom({ force = false, scrollTop = 0, clientHeight = 0, scrollHeight = 0, threshold = 96 } = {}) {
    if (force) return true
    if (scrollHeight <= clientHeight) return true
    return (scrollHeight - (scrollTop + clientHeight)) <= threshold
  }

  function buildPaThreadRotateRequest(summaryHint) {
    const hint = typeof summaryHint === 'string' ? summaryHint.trim() : ''
    return hint ? { summary_hint: hint } : {}
  }

  function resolveDiscussSessionReceipt(data) {
    const sessionId = normalizePaSessionId(data?.session_id)
      ?? normalizePaSessionId(data?.session?.id)
      ?? null
    return {
      sessionId,
      discussMessageId: data?.discuss_message_id ? String(data.discuss_message_id) : null,
      session: data?.session ?? null,
    }
  }
