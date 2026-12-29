/**
 * Versioned ActivityItem extension point.
 *
 * Kode owns the card/drawer shell, content-block renderer, status pills, action
 * slots, accessibility and refresh semantics. Plugins register a provider and
 * only supply values, status, content blocks, action descriptors and an action
 * handler. Unknown versions/types/fields and provider failures degrade safely
 * so one plugin can never break built-in activity sources.
 */

export const ACTIVITY_CONTRACT_VERSION = 1
export const ACTIVITY_SCHEMA_VERSION = 1

const DEFAULT_LIST_TIMEOUT_MS = 5000
const DEFAULT_ACT_TIMEOUT_MS = 15000
const MAX_PROVIDERS = 64
const MAX_ITEMS_PER_PROVIDER = 100
const MAX_PROCESSED_PER_PROVIDER = 50
const MAX_ACTIONS = 20
const MAX_TAGS = 8
const MAX_BLOCKS = 40
const MAX_SECTIONS = 20
const MAX_SUPERSEDES = 32
const MAX_STEPS = 12
const MAX_TEXT = 8000
const MAX_MESSAGE = 500
const MAX_PAYLOAD_BYTES = 8 * 1024

const TONES = new Set(['amber', 'blue', 'violet', 'cyan', 'rose', 'green', 'neutral'])
const TONE_ALIASES = new Map([
  ['gray', 'neutral'], ['grey', 'neutral'], ['slate', 'neutral'], ['default', 'neutral'],
  ['red', 'rose'], ['error', 'rose'], ['danger', 'rose'],
  ['yellow', 'amber'], ['orange', 'amber'], ['warning', 'amber'], ['warn', 'amber'],
  ['purple', 'violet'], ['teal', 'cyan'], ['success', 'green'], ['info', 'blue'],
])
const ACTION_STYLES = new Set(['primary', 'outline', 'danger', 'blue', 'ghost'])
const ACTION_STYLE_ALIASES = new Map([
  ['secondary', 'outline'], ['default', 'outline'], ['link', 'ghost'], ['text', 'ghost'],
  ['destructive', 'danger'], ['error', 'danger'], ['warn', 'outline'],
])
const ACTION_SCOPES = new Set(['card', 'drawer', 'both', 'draft'])
const SCOPE_KINDS = new Set(['plugin', 'partner', 'session', 'custom'])

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const finiteTime = value => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null
}
const integer = (value, fallback = 0) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback
const letter = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const identifier = (value, max) => {
  const raw = letter(value, max)
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(raw) ? raw : ''
}
const text = (value, max = MAX_TEXT) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''
const stringList = (value, max, itemMax = 240) => Array.isArray(value)
  ? [...new Set(value.map(item => letter(item, itemMax)).filter(Boolean))].slice(0, max)
  : []

function toneOf(value, fallback = 'neutral') {
  const raw = letter(value, 32).toLowerCase()
  if (!raw) return fallback
  if (TONES.has(raw)) return raw
  return TONE_ALIASES.get(raw) ?? fallback
}

function styleOf(value) {
  const raw = letter(value, 32).toLowerCase()
  if (ACTION_STYLES.has(raw)) return raw
  return ACTION_STYLE_ALIASES.get(raw) ?? 'outline'
}

function scopeOf(value) {
  const raw = letter(value, 16).toLowerCase()
  return ACTION_SCOPES.has(raw) ? raw : 'both'
}

function payloadOf(value) {
  if (!object(value)) return undefined
  try {
    const encoded = JSON.stringify(value)
    if (Buffer.byteLength(encoded) > MAX_PAYLOAD_BYTES) return undefined
    return structuredClone(value)
  } catch {
    return undefined
  }
}

function normalizeAction(raw, index = 0) {
  if (!object(raw)) return null
  const id = identifier(raw.id ?? raw.actionId ?? raw.action_id, 80)
  if (!id) return null
  const label = letter(raw.label ?? raw.title ?? raw.text, 80) || id
  return {
    id,
    label,
    style: styleOf(raw.style ?? raw.variant),
    scope: scopeOf(raw.scope ?? raw.placement),
    disabled: raw.disabled === true,
    disabledReason: letter(raw.disabledReason ?? raw.disabled_reason, 200),
    busyLabel: letter(raw.busyLabel ?? raw.busy_label, 80),
    confirmLabel: letter(raw.confirmLabel ?? raw.confirm_label, 80),
    ...(raw.payload !== undefined ? (() => {
      const payload = payloadOf(raw.payload)
      return payload === undefined ? {} : { payload }
    })() : {}),
  }
}

function normalizeActions(raw) {
  if (!Array.isArray(raw)) return []
  const actions = []
  const seen = new Set()
  for (const entry of raw) {
    const action = normalizeAction(entry, actions.length)
    if (!action || seen.has(action.id)) continue
    seen.add(action.id)
    actions.push(action)
    if (actions.length >= MAX_ACTIONS) break
  }
  return actions
}

function actionIds(raw, actions) {
  if (!Array.isArray(raw)) return null
  const known = new Set(actions.map(action => action.id))
  const ids = []
  const seen = new Set()
  for (const entry of raw) {
    const id = letter(typeof entry === 'string' ? entry : entry?.id, 80)
    if (!id || seen.has(id) || !known.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function normalizeTags(raw) {
  return [...new Set(stringList(raw, MAX_TAGS, 60).map(tag => tag.replace(/^#+/, '')).filter(Boolean))]
}

function normalizeStepList(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map(step => {
      if (typeof step === 'string') return letter(step, 400)
      if (object(step)) return letter(step.title ?? step.text ?? step.label ?? step.value, 400)
      return ''
    })
    .filter(Boolean)
}

function normalizeBlock(raw) {
  if (typeof raw === 'string') {
    const value = text(raw)
    return value ? { type: 'text', label: '', text: value } : null
  }
  if (!object(raw)) return null
  const type = letter(raw.type ?? raw.kind, 40).toLowerCase()
  if (type === 'text' || type === 'paragraph' || type === 'p') {
    const label = letter(raw.label ?? raw.title, 120)
    const value = text(raw.text ?? raw.value)
    return label || value ? { type: 'text', label, text: value } : null
  }
  if (type === 'field' || type === 'kv') {
    const label = letter(raw.label ?? raw.name, 120)
    const value = text(raw.value ?? raw.text)
    return label || value ? { type: 'field', label, value } : null
  }
  if (type === 'context') {
    const label = letter(raw.label ?? raw.title, 120)
    const value = text(raw.text ?? raw.value)
    return label || value ? { type: 'context', label, text: value } : null
  }
  if (type === 'steps' || type === 'list' || type === 'ordered-list') {
    const all = normalizeStepList(raw.steps ?? raw.items)
    if (!all.length) return null
    const max = Math.min(MAX_STEPS, Math.max(1, integer(raw.max, MAX_STEPS)))
    return {
      type: 'steps',
      label: letter(raw.label ?? raw.title, 120),
      steps: all.slice(0, max),
      total: all.length,
      max,
    }
  }
  if (type === 'draft') {
    const value = text(raw.value ?? raw.text ?? raw.content, 10000)
    return {
      type: 'draft',
      label: letter(raw.label ?? raw.title, 120),
      value,
      editable: raw.editable === true,
      maxLength: Math.min(10000, Math.max(1, integer(raw.maxLength ?? raw.max_length, 4096))),
      format: letter(raw.format, 20) || 'markdown',
      saveActionId: letter(raw.saveActionId ?? raw.save_action_id, 80),
      saveLabel: letter(raw.saveLabel ?? raw.save_label, 80),
      ariaLabel: letter(raw.ariaLabel ?? raw.aria_label, 160),
      footNote: letter(raw.footNote ?? raw.foot_note, 300),
    }
  }
  if (type === 'notice' || type === 'banner') {
    const title = letter(raw.title, 160)
    const value = text(raw.text ?? raw.value, MAX_TEXT)
    if (!title && !value) return null
    return { type: 'notice', tone: toneOf(raw.tone, 'neutral'), title, text: value }
  }
  const fallback = text(raw.text ?? raw.value ?? raw.content)
  if (fallback) return { type: 'text', label: letter(raw.label ?? raw.title, 120), text: fallback }
  return null
}

function normalizeBlocks(raw, budget = { remaining: MAX_BLOCKS }) {
  if (!Array.isArray(raw)) return []
  const blocks = []
  for (const entry of raw) {
    if (budget.remaining <= 0) break
    const block = normalizeBlock(entry)
    if (!block) continue
    blocks.push(block)
    budget.remaining -= 1
  }
  return blocks
}

function normalizeBanner(raw) {
  if (typeof raw === 'string') {
    const value = text(raw)
    return value ? { tone: 'neutral', title: '', text: value } : null
  }
  if (!object(raw)) return null
  const title = letter(raw.title, 160)
  const value = text(raw.text ?? raw.value, MAX_TEXT)
  if (!title && !value) return null
  return { tone: toneOf(raw.tone, 'neutral'), title, text: value }
}

function normalizeSections(raw, budget) {
  if (!Array.isArray(raw)) return []
  const sections = []
  for (const [index, entry] of raw.entries()) {
    if (sections.length >= MAX_SECTIONS || budget.remaining <= 0) break
    if (!object(entry)) continue
    const title = letter(entry.title ?? entry.label, 160)
    let blocks
    if (Array.isArray(entry.blocks)) blocks = normalizeBlocks(entry.blocks, budget)
    else if (Array.isArray(entry.content)) blocks = normalizeBlocks(entry.content, budget)
    else if (typeof entry.content === 'string' || typeof entry.text === 'string') {
      blocks = normalizeBlocks([{ type: 'text', text: entry.text ?? entry.content }], budget)
    } else blocks = []
    if (!title && !blocks.length) continue
    sections.push({
      id: letter(entry.id, 80) || `section-${index + 1}`,
      title,
      blocks,
    })
  }
  return sections
}

function normalizeStatus(raw) {
  const status = raw.status
  let value = '', label = '', tone = 'neutral'
  if (object(status)) {
    value = letter(status.value ?? status.kind ?? status.code, 80)
    label = letter(status.label ?? status.text, 80)
    tone = toneOf(status.tone, 'neutral')
  } else if (typeof status === 'string') {
    value = letter(status, 80)
    label = letter(raw.statusLabel ?? raw.status_label ?? status, 80)
    tone = toneOf(raw.statusTone ?? raw.status_tone, 'neutral')
  }
  if (!value) value = letter(raw.statusValue ?? raw.status_value, 80)
  if (!label) label = letter(raw.statusLabel ?? raw.status_label, 80)
  if (tone === 'neutral') tone = toneOf(raw.statusTone ?? raw.status_tone, 'neutral')
  if (!value && !label) return null
  return { value, label: label || value, tone }
}

function normalizeCard(raw, top, budget) {
  let blocks
  if (Array.isArray(raw.blocks)) blocks = normalizeBlocks(raw.blocks, budget)
  else if (typeof raw.body === 'string') {
    blocks = normalizeBlocks([{ type: 'text', text: raw.body }], budget)
  } else if (Array.isArray(raw.body)) {
    blocks = normalizeBlocks(raw.body, budget)
  } else if (object(raw.body)) {
    blocks = normalizeBlocks([raw.body], budget)
  } else if (Array.isArray(top.blocks)) {
    blocks = normalizeBlocks(top.blocks, budget)
  } else if (typeof raw.summary === 'string' && raw.summary.trim()) {
    blocks = normalizeBlocks([{ type: 'text', text: raw.summary }], budget)
  } else if (top.summary) {
    blocks = normalizeBlocks([{ type: 'text', text: top.summary }], budget)
  } else blocks = []
  return {
    title: letter(raw.title, 300) || top.title,
    meta: letter(raw.meta ?? raw.subtitle, 500),
    blocks,
    rationale: letter(raw.rationale ?? top.rationale, 2000),
    tags: normalizeTags(raw.tags ?? top.tags),
  }
}

function normalizeDrawer(raw, top, budget) {
  let sections
  if (Array.isArray(raw.sections)) sections = normalizeSections(raw.sections, budget)
  else if (Array.isArray(raw.blocks)) sections = normalizeSections([{ id: 'body', blocks: raw.blocks }], budget)
  else if (Array.isArray(top.sections)) sections = normalizeSections(top.sections, budget)
  else if (Array.isArray(top.blocks)) sections = normalizeSections([{ id: 'body', blocks: top.blocks }], budget)
  else sections = []
  return {
    eyebrow: letter(raw.eyebrow, 120),
    title: letter(raw.title, 300) || top.title,
    meta: letter(raw.meta, 300),
    banner: normalizeBanner(raw.banner ?? top.banner),
    sections,
    footerNote: letter(raw.footerNote ?? raw.footer_note ?? top.footerNote, 500),
  }
}

/**
 * Normalize one provider item into the stable Kode plugin-item shape.
 * Unknown fields and unknown block types degrade instead of throwing.
 * @param {string} providerId
 * @param {unknown} raw
 * @returns {object|null}
 */
export function normalizeActivityItem(providerId, raw) {
  if (!object(raw)) return null
  const itemId = identifier(raw.id ?? raw.itemId ?? raw.item_id ?? raw.key, 240)
  if (!itemId) return null
  const rawCard = object(raw.card) ? raw.card : {}
  const rawDrawer = object(raw.drawer) ? raw.drawer : {}
  const title = letter(raw.title ?? rawCard.title ?? rawDrawer.title ?? raw.summary, 300)
  const summary = text(raw.summary ?? rawCard.summary, 4000)
  const scopeRaw = raw.scope
  const scopeLabel = letter(
    raw.scopeLabel ?? raw.scope_label ?? (object(scopeRaw) ? scopeRaw.label : scopeRaw) ?? raw.source?.label,
    160,
  )
  const scopeKindRaw = letter(raw.scopeKind ?? raw.scope_kind ?? (object(scopeRaw) ? scopeRaw.kind : ''), 32).toLowerCase()
  const scopeKind = SCOPE_KINDS.has(scopeKindRaw) ? scopeKindRaw : 'plugin'
  const kindLabel = letter(raw.kindLabel ?? raw.kind_label ?? raw.kind ?? rawCard.kindLabel, 80)
  const kindTone = raw.kindTone === undefined && raw.kind_tone === undefined
    ? 'cyan'
    : toneOf(raw.kindTone ?? raw.kind_tone, 'cyan')
  const status = normalizeStatus(raw)
  const tags = normalizeTags(raw.tags ?? rawCard.tags)
  const createdAt = finiteTime(raw.createdAt ?? raw.created_at)
  const updatedAt = finiteTime(raw.updatedAt ?? raw.updated_at ?? raw.updated)
  const sessionId = letter(raw.sessionId ?? raw.session_id ?? raw.source?.sessionId, 240)
  const supersedes = stringList(raw.supersedes ?? raw.supersede, MAX_SUPERSEDES, 240)
  const actions = normalizeActions(raw.actions)
  const card = normalizeCard(
    rawCard,
    { title, summary, rationale: raw.rationale, tags, blocks: raw.blocks },
    { remaining: MAX_BLOCKS },
  )
  const drawer = normalizeDrawer(rawDrawer, {
    title, kindLabel, banner: raw.banner, sections: raw.sections, blocks: raw.blocks, footerNote: raw.footerNote,
  }, { remaining: MAX_BLOCKS })
  const allActions = actions
  const cardActionIds = actionIds(rawCard.actions ?? raw.cardActions ?? raw.card_actions, allActions)
  const drawerActionIds = actionIds(rawDrawer.actions ?? raw.drawerActions ?? raw.drawer_actions, allActions)
  const cardTags = card.tags.length ? card.tags : tags
  if (!title && !summary && !card.blocks.length && !drawer.sections.length) return null
  return {
    itemId,
    schemaVersion: Number.isFinite(Number(raw.schemaVersion)) ? Math.trunc(Number(raw.schemaVersion)) : ACTIVITY_SCHEMA_VERSION,
    title,
    summary,
    scopeLabel,
    scopeKind,
    kindLabel,
    kindTone,
    status,
    tags,
    createdAt,
    updatedAt,
    sessionId,
    supersedes,
    actions: allActions,
    card: {
      title: card.title,
      meta: card.meta,
      blocks: card.blocks,
      rationale: card.rationale,
      tags: cardTags,
      actionIds: cardActionIds,
    },
    drawer: {
      ...drawer,
      actionIds: drawerActionIds,
    },
  }
}

/**
 * Normalize a provider's optional processed/history projection.
 * @param {string} providerId
 * @param {unknown} raw
 * @returns {object|null}
 */
export function normalizeProcessedItem(providerId, raw) {
  if (!object(raw)) return null
  const itemId = identifier(raw.id ?? raw.itemId ?? raw.item_id ?? raw.key, 240)
  if (!itemId) return null
  const resolvedAt = finiteTime(raw.resolvedAt ?? raw.resolved_at ?? raw.closed ?? raw.updatedAt ?? raw.updated_at)
  if (!resolvedAt) return null
  const title = letter(raw.title, 300) || letter(raw.summary, 300) || itemId
  const summary = text(raw.summary, 2000)
  const resultRaw = object(raw.result) ? raw.result : { label: raw.result }
  const resultValue = letter(resultRaw.value ?? resultRaw.kind ?? resultRaw.code, 64)
  const resultLabel = letter(resultRaw.label ?? resultRaw.text, 80)
  const resultTone = toneOf(resultRaw.tone, 'neutral')
  const sessionId = letter(raw.sessionId ?? raw.session_id ?? raw.source?.sessionId, 240)
  const supersedes = stringList(raw.supersedes ?? raw.supersede, MAX_SUPERSEDES, 240)
  return {
    itemId,
    schemaVersion: Number.isFinite(Number(raw.schemaVersion)) ? Math.trunc(Number(raw.schemaVersion)) : ACTIVITY_SCHEMA_VERSION,
    title,
    summary,
    resolvedAt,
    result: { value: resultValue, label: resultLabel, tone: resultTone },
    sessionId,
    supersedes,
  }
}

function validProvider(provider) {
  if (!object(provider)) return { ok: false, code: 'invalid_provider', error: 'Activity provider must be an object' }
  const id = identifier(provider.id, 64)
  if (!id) return { ok: false, code: 'invalid_provider', error: 'Activity provider id is required' }
  if (provider.contractVersion !== ACTIVITY_CONTRACT_VERSION) {
    return {
      ok: false,
      code: 'unsupported_contract_version',
      error: `Activity provider contractVersion ${String(provider.contractVersion)} is unsupported (expected ${ACTIVITY_CONTRACT_VERSION})`,
    }
  }
  if (typeof provider.list !== 'function') {
    return { ok: false, code: 'invalid_provider', error: 'Activity provider list() is required' }
  }
  if (provider.act !== undefined && typeof provider.act !== 'function') {
    return { ok: false, code: 'invalid_provider', error: 'Activity provider act must be a function when present' }
  }
  if (provider.listProcessed !== undefined && typeof provider.listProcessed !== 'function') {
    return { ok: false, code: 'invalid_provider', error: 'Activity provider listProcessed must be a function when present' }
  }
  return { ok: true, provider }
}

function withTimeout(label, work, timeoutMs, parentSignal) {
  if (parentSignal?.aborted) {
    return Promise.reject(parentSignal.reason ?? new Error(`${label} aborted`))
  }
  const controller = new AbortController()
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
  const promise = Promise.resolve().then(() => work(signal))
  promise.catch(() => {})
  let timer
  let onAbort
  const timeout = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error(`${label} aborted`))
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => controller.abort(new Error(`${label} timed out`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  })
}

export function createActivityRegistry({
  logger = null,
  onChange = null,
  now = () => Date.now(),
  listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
  actTimeoutMs = DEFAULT_ACT_TIMEOUT_MS,
} = {}) {
  const providers = new Map()
  const failureMessages = new Map()
  let disposed = false

  const reportError = (providerId, operation, error) => {
    const message = String(error?.message ?? error ?? 'unknown error').slice(0, 300)
    const key = `${operation}:${message}`
    if (failureMessages.get(providerId) === key) return
    failureMessages.set(providerId, key)
    try { logger?.warn?.(`[kodeActivity] provider "${providerId}" ${operation} failed: ${message}`) } catch {}
  }

  const clearError = providerId => { failureMessages.delete(providerId) }

  const callList = async (provider, method, context = {}) => {
    const request = {
      now: Number.isFinite(Number(context.now)) ? Math.trunc(Number(context.now)) : now(),
      signal: context.signal,
      contractVersion: ACTIVITY_CONTRACT_VERSION,
    }
    const value = await withTimeout(
      `kodeActivity ${provider.id}.${method}`,
      signal => provider[method]({ ...request, signal }),
      listTimeoutMs,
      context.signal,
    )
    if (Array.isArray(value)) return value
    if (object(value) && Array.isArray(value.items)) return value.items
    return []
  }

  const list = async (context = {}) => {
    if (disposed) return { items: [], errors: [] }
    const errors = []
    const settled = await Promise.all([...providers.values()].map(async provider => {
      try {
        const rows = await callList(provider, 'list', context)
        clearError(provider.id)
        return { provider, rows }
      } catch (error) {
        reportError(provider.id, 'list', error)
        errors.push({ providerId: provider.id, operation: 'list', message: String(error?.message ?? error).slice(0, 300) })
        return null
      }
    }))
    const items = []
    for (const result of settled) {
      if (!result) continue
      const { provider, rows } = result
      const seen = new Set()
      let count = 0
      for (const raw of rows) {
        if (count >= MAX_ITEMS_PER_PROVIDER) break
        const item = normalizeActivityItem(provider.id, raw)
        if (!item) continue
        const entityKey = `plugin:${provider.id}:${item.itemId}`
        if (seen.has(entityKey)) continue
        seen.add(entityKey)
        count += 1
        items.push({
          schemaVersion: item.schemaVersion,
          kind: 'plugin',
          blocking: false,
          entityKey,
          subjectKey: entityKey,
          providerId: provider.id,
          itemId: item.itemId,
          title: item.title,
          summary: item.summary,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          source: { type: 'plugin', providerId: provider.id, label: item.scopeLabel || provider.label || provider.id },
          supersedes: item.supersedes,
          plugin: {
            ...item,
            itemId: item.itemId,
            actions: item.actions,
          },
        })
      }
    }
    return { items, errors }
  }

  const listProcessed = async (context = {}) => {
    if (disposed) return { items: [], errors: [] }
    const errors = []
    const settled = await Promise.all([...providers.values()].filter(provider => typeof provider.listProcessed === 'function').map(async provider => {
      try {
        const rows = await callList(provider, 'listProcessed', context)
        clearError(provider.id)
        return { provider, rows }
      } catch (error) {
        reportError(provider.id, 'listProcessed', error)
        errors.push({ providerId: provider.id, operation: 'listProcessed', message: String(error?.message ?? error).slice(0, 300) })
        return null
      }
    }))
    const items = []
    for (const result of settled) {
      if (!result) continue
      const { provider, rows } = result
      const seen = new Set()
      let count = 0
      for (const raw of rows) {
        if (count >= MAX_PROCESSED_PER_PROVIDER) break
        const item = normalizeProcessedItem(provider.id, raw)
        if (!item) continue
        const entityKey = `plugin:${provider.id}:${item.itemId}`
        if (seen.has(entityKey)) continue
        seen.add(entityKey)
        count += 1
        items.push({
          entityKey,
          providerId: provider.id,
          itemId: item.itemId,
          kind: 'plugin',
          title: item.title,
          summary: item.summary,
          result: item.result,
          resolvedAt: item.resolvedAt,
          sessionId: item.sessionId,
          source: { type: 'plugin', providerId: provider.id, label: provider.label || provider.id },
          supersedes: item.supersedes,
        })
      }
    }
    return { items, errors }
  }

  const act = async (request = {}) => {
    if (disposed) return { ok: false, code: 'registry_disposed', error: '活动扩展点已停止' }
    const providerId = letter(request.providerId ?? request.provider_id, 64)
    const itemId = letter(request.itemId ?? request.item_id, 240)
    const actionId = letter(request.actionId ?? request.action_id, 80)
    if (!providerId || !itemId || !actionId) {
      return { ok: false, code: 'invalid_request', error: '缺少 providerId、itemId 或 actionId' }
    }
    const provider = providers.get(providerId)
    if (!provider) return { ok: false, code: 'provider_not_found', error: '活动插件不可用，请刷新后重试' }
    if (typeof provider.act !== 'function') return { ok: false, code: 'action_not_supported', error: '该插件不支持动作' }
    const signal = request.signal
    try {
      const result = await withTimeout(
        `kodeActivity ${providerId}.act`,
        actSignal => provider.act({
          providerId,
          itemId,
          actionId,
          payload: object(request.payload) ? request.payload : {},
          requestId: letter(request.requestId ?? request.request_id, 160),
          contractVersion: ACTIVITY_CONTRACT_VERSION,
          signal: actSignal,
        }),
        actTimeoutMs,
        signal,
      )
      clearError(providerId)
      if (!object(result) || result.ok !== true) {
        return {
          ok: false,
          code: letter(result?.code, 80) || 'provider_rejected',
          error: letter(result?.error ?? result?.message, MAX_MESSAGE) || '操作未完成',
        }
      }
      notify(providerId)
      return {
        ok: true,
        code: letter(result.code, 80),
        message: letter(result.message, 300),
        accepted: result.accepted === true,
      }
    } catch (error) {
      const message = String(error?.message ?? error ?? '')
      const timedOut = /timed out/i.test(message)
      reportError(providerId, 'act', error)
      return {
        ok: false,
        code: timedOut ? 'provider_timeout' : 'provider_error',
        error: timedOut ? '插件操作超时，请稍后重试' : (letter(message, MAX_MESSAGE) || '插件操作失败'),
      }
    }
  }

  const registerProvider = provider => {
    if (disposed) throw Object.assign(new Error('Activity registry is disposed'), { code: 'registry_disposed' })
    const checked = validProvider(provider)
    if (!checked.ok) throw Object.assign(new Error(checked.error), { code: checked.code })
    if (!providers.has(provider.id) && providers.size >= MAX_PROVIDERS) {
      throw Object.assign(new Error('Too many activity providers'), { code: 'too_many_providers' })
    }
    const record = {
      ...provider,
      id: letter(provider.id, 64),
      label: letter(provider.label ?? provider.name, 120),
      version: letter(provider.version, 80),
    }
    providers.set(record.id, record)
    clearError(record.id)
    notify(record.id)
    return () => {
      if (providers.get(record.id) === record) providers.delete(record.id)
    }
  }

  const notify = providerId => {
    if (disposed) return
    try { onChange?.(providerId ? letter(providerId, 64) : '') } catch (error) {
      try { logger?.warn?.(`[kodeActivity] notify failed: ${String(error?.message ?? error)}`) } catch {}
    }
  }

  const dispose = () => {
    disposed = true
    providers.clear()
    failureMessages.clear()
  }

  return {
    contractVersion: ACTIVITY_CONTRACT_VERSION,
    registerProvider,
    notify,
    list,
    listProcessed,
    act,
    dispose,
  }
}
