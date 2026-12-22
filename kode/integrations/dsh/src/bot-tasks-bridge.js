import { randomUUID } from 'node:crypto'

const PREFIX = '/api/v1/messaging/'
const TASKS = `${PREFIX}workbench/bot-tasks`
const BOTS = `${PREFIX}workbench/bots`
const NOTIFY_MAIN = `${PREFIX}workbench/notify-main`
const KINDS = new Set(['task', 'plan', 'outbound'])
const STATUSES = new Set(['planned', 'in_progress', 'waiting', 'needs_user', 'done', 'cancelled'])
const SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{1,160}$/
const CLOSED_STATUSES = new Set(['done', 'cancelled'])

function clean(value, max = 240) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const text = String(value).trim()
  return text.length > max ? text.slice(0, max) : text
}

function cleanSource(value) {
  const source = clean(value, 64)
  if (!SOURCE_RE.test(source)) throw new Error('source must be 1-64 letters, digits, dot, dash or underscore')
  return source
}

function cleanKey(value) {
  const key = clean(value, 160)
  return IDEMPOTENCY_RE.test(key) ? key : ''
}

function cleanKind(value, fallback = 'task') {
  const kind = clean(value, 32) || fallback
  if (!KINDS.has(kind)) throw new Error(`unsupported task kind: ${kind}`)
  return kind
}

function cleanStatus(value, fallback = 'planned') {
  const status = clean(value, 32) || fallback
  if (!STATUSES.has(status)) throw new Error(`unsupported task status: ${status}`)
  return status
}

function cleanPayload(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('payload must be an object')
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > 16 * 1024) throw new Error('payload exceeds 16 KiB')
  return structuredClone(value)
}

function taskOrigin(task) {
  const origin = task?.payload?.origin
  return origin && typeof origin === 'object' && !Array.isArray(origin) ? origin : null
}

function mergeOrigin(existing, source, input) {
  const externalId = clean(input.externalId, 240)
  const dedupeKey = clean(input.dedupeKey, 320) || (externalId ? `${source}:${externalId}` : '')
  const origin = {
    source,
    ...(existing && typeof existing === 'object' ? existing : {}),
    ...(clean(input.sourceName, 80) ? { sourceName: clean(input.sourceName, 80) } : {}),
    ...(externalId ? { externalId } : {}),
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(clean(input.threadId, 240) ? { threadId: clean(input.threadId, 240) } : {}),
    ...(clean(input.sourceUrl, 1000) ? { sourceUrl: clean(input.sourceUrl, 1000) } : {}),
    updatedAt: Date.now(),
  }
  return origin
}

function partnerView(row) {
  return {
    id: clean(row?.id, 120),
    name: clean(row?.name, 120) || clean(row?.id, 120),
    ...(row?.avatar ? { avatar: String(row.avatar).slice(0, 1000) } : {}),
    ...(row?.outbound ? { outbound: String(row.outbound) } : {}),
  }
}

function buildTask(input, { bot, payload, existing } = {}) {
  const title = clean(input.title ?? existing?.title, 200)
  if (!title) throw new Error('title is required')
  const kind = cleanKind(input.kind ?? existing?.kind, existing?.kind ?? 'task')
  const status = cleanStatus(input.status ?? existing?.status, existing?.status ?? 'planned')
  const detail = input.detail !== undefined ? input.detail : existing?.detail
  const reason = input.reason !== undefined ? input.reason : existing?.reason
  const body = {
    ...(existing?.id ? { id: existing.id } : {}),
    ...(bot ? { bot: bot.id } : {}),
    kind,
    title,
    ...(detail !== undefined ? { detail: clean(detail, 8000) } : {}),
    status,
    ...(reason !== undefined ? { reason: clean(reason, 500) } : {}),
    ...(input.due !== undefined ? { due: Number(input.due) > 0 ? Number(input.due) : 0 } : {}),
    ...(Array.isArray(input.dependsOn) ? {
      depends_on: input.dependsOn.map(value => clean(value, 200)).filter(Boolean).slice(0, 32),
    } : {}),
    ...(clean(input.traceId, 200) ? { trace_id: clean(input.traceId, 200) } : {}),
    ...(clean(input.parentTaskId, 200) ? { parent_task_id: clean(input.parentTaskId, 200) } : {}),
    ...(payload ? { payload } : {}),
  }
  return body
}

export function createKodeBotTasks(admin, {
  resolveOwnerPartner = async () => null,
  logger,
} = {}) {
  if (!admin || typeof admin.call !== 'function') throw new TypeError('admin backend client is required')
  const inFlight = new Map()

  const roster = async signal => {
    const value = await admin.call(BOTS, undefined, signal)
    return Array.isArray(value?.bots) ? value.bots : []
  }
  const allTasks = async signal => {
    const value = await admin.call(TASKS, undefined, signal)
    return Array.isArray(value?.tasks) ? value.tasks : []
  }
  const requirePartner = async (ownerPartnerId, signal) => {
    const id = clean(ownerPartnerId, 120)
    if (!id) throw new Error('ownerPartnerId is required')
    const row = (await roster(signal)).find(item => item?.id === id)
    if (!row) throw new Error(`unknown ownerPartnerId: ${id}`)
    return row
  }
  const serialize = async (key, work) => {
    const previous = inFlight.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    inFlight.set(key, next)
    try { return await next } finally {
      if (inFlight.get(key) === next) inFlight.delete(key)
    }
  }

  const forSource = sourceValue => {
    const source = cleanSource(sourceValue)
    const scopedTask = async (taskId, signal) => {
      const id = clean(taskId, 240)
      if (!id) throw new Error('taskId is required')
      const task = (await allTasks(signal)).find(row => row?.id === id)
      if (!task || taskOrigin(task)?.source !== source) {
        throw Object.assign(new Error('task not found for this source'), { code: 'not_found' })
      }
      return task
    }
    const write = async (input, signal) => {
      const payload = cleanPayload(input.payload)
      const externalId = clean(input.externalId, 240)
      const explicitId = clean(input.taskId ?? input.id, 240)
      const tasks = await allTasks(signal)
      const existing = explicitId
        ? tasks.find(task => task?.id === explicitId)
        : externalId
          ? tasks.find(task =>
            taskOrigin(task)?.source === source && taskOrigin(task)?.externalId === externalId)
          : null
      if (explicitId && (!existing || taskOrigin(existing)?.source !== source)) {
        throw Object.assign(new Error('task not found for this source'), { code: 'not_found' })
      }
      if (existing?.closed || CLOSED_STATUSES.has(existing?.status)) {
        return { task: existing, created: false, unchanged: true }
      }
      if (existing && input.ownerPartnerId && clean(input.ownerPartnerId, 120) !== existing.bot) {
        throw Object.assign(new Error('cannot move a source task to another partner'), { code: 'forbidden' })
      }
      const bot = existing
        ? (await roster(signal)).find(item => item?.id === existing.bot)
        : await requirePartner(input.ownerPartnerId, signal)
      if (!bot) throw new Error(`owner partner no longer exists: ${existing.bot}`)
      const origin = mergeOrigin(taskOrigin(existing), source, input)
      const mergedPayload = {
        ...(existing?.payload && typeof existing.payload === 'object' ? existing.payload : {}),
        ...payload,
        origin,
      }
      const body = buildTask(
        { ...input, ownerPartnerId: bot.id },
        { bot: existing ? null : bot, payload: mergedPayload, existing },
      )
      const applied = await admin.call(TASKS, { action: 'upsert', task: body }, signal)
      return { task: applied.task, created: !existing }
    }
    return {
      async list({ ownerPartnerId = '', includeClosed = false } = {}, signal) {
        const tasks = await allTasks(signal)
        const owner = clean(ownerPartnerId, 120)
        return tasks.filter(task => taskOrigin(task)?.source === source
          && (!owner || task.bot === owner)
          && (includeClosed || !task.closed))
      },
      async find(externalIdValue, { ownerPartnerId = '' } = {}, signal) {
        const externalId = clean(externalIdValue, 240)
        if (!externalId) return null
        const owner = clean(ownerPartnerId, 120)
        return (await allTasks(signal)).find(task => taskOrigin(task)?.source === source
          && taskOrigin(task)?.externalId === externalId
          && (!owner || task.bot === owner)) ?? null
      },
      async get(taskId, signal) {
        try { return await scopedTask(taskId, signal) } catch (error) {
          if (error?.code === 'not_found') return null
          throw error
        }
      },
      async upsert(input = {}, signal) {
        const externalId = clean(input.externalId, 240)
        const key = `${source}:${externalId || clean(input.taskId, 240) || 'new'}`
        return serialize(key, () => write(input, signal))
      },
      async update(taskIdValue, patch = {}, signal) {
        const current = await scopedTask(taskIdValue, signal)
        if (patch.ownerPartnerId && clean(patch.ownerPartnerId, 120) !== current.bot) {
          throw Object.assign(new Error('cannot move a source task to another partner'), { code: 'forbidden' })
        }
        if (current.closed || CLOSED_STATUSES.has(current.status)) {
          return { task: current, created: false, unchanged: true }
        }
        return serialize(`${source}:${current.id}`, () => write({
          ownerPartnerId: current.bot,
          externalId: taskOrigin(current)?.externalId,
          ...current,
          ...patch,
          payload: { ...(current.payload ?? {}), ...cleanPayload(patch.payload) },
        }, signal))
      },
      async resolve(taskIdValue, outcome = {}, signal) {
        const current = await scopedTask(taskIdValue, signal)
        if (current.closed || CLOSED_STATUSES.has(current.status)) {
          return { task: current, created: false, unchanged: true }
        }
        const status = outcome.status === 'cancelled' ? 'cancelled' : 'done'
        const payload = {
          ...(current.payload ?? {}),
          origin: {
            ...(taskOrigin(current) ?? {}),
            outcome: {
              status: clean(outcome.outcomeStatus, 80) || status,
              summary: clean(outcome.reason, 500),
              updatedAt: Date.now(),
            },
          },
        }
        const applied = await admin.call(TASKS, {
          action: 'upsert',
          task: {
            id: current.id,
            status,
            reason: clean(outcome.reason, 500),
            payload,
          },
        }, signal)
        return { task: applied.task, created: false }
      },
    }
  }

  const ownerPartnerForAgent = async (agent, signal) => {
    if (typeof resolveOwnerPartner !== 'function') return null
    try {
      const partner = await resolveOwnerPartner(agent, signal)
      const id = typeof partner === 'string' ? clean(partner, 120) : clean(partner?.id, 120)
      return id || null
    } catch (error) {
      logger?.debug?.('kodeBotTasks owner resolve failed: %s', error?.message ?? error)
      return null
    }
  }

  return {
    forSource,
    async notifyMain(input = {}, signal) {
      const ownerPartnerId = clean(input.ownerPartnerId ?? input.owner_partner_id, 120)
      if (!ownerPartnerId) {
        return { ok: false, code: 'owner_partner_required', error: 'ownerPartnerId is required' }
      }
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      if (!text) return { ok: false, code: 'text_required', error: 'text is required' }
      if (Buffer.byteLength(text) > 64 * 1024) {
        return { ok: false, code: 'text_too_long', error: 'text exceeds 64 KiB' }
      }
      const taskId = clean(input.taskId ?? input.task_id, 160)
      const partnerTaskId = clean(input.partnerTaskId ?? input.partner_task_id, 160)
      const rawKey = input.key === undefined || input.key === null ? '' : String(input.key).trim()
      const key = rawKey
        ? cleanKey(rawKey)
        : cleanKey(taskId ? `notify-main.${taskId}` : '') || `notify-main-${randomUUID()}`
      if (!key) {
        return {
          ok: false,
          code: 'invalid_key',
          error: 'key must be 1-160 ASCII letters, digits, ".", "_", ":", or "-"',
        }
      }
      try {
        const result = await admin.call(NOTIFY_MAIN, {
          owner_partner_id: ownerPartnerId,
          text,
          key,
          ...(taskId ? { task_id: taskId } : {}),
          ...(partnerTaskId ? { partner_task_id: partnerTaskId } : {}),
        }, signal)
        if (result?.ok === false) return result
        return { ...(result && typeof result === 'object' ? result : {}), ok: true }
      } catch (error) {
        return {
          ok: false,
          code: clean(error?.code, 80) || (error?.endpointMissing ? 'notify_main_unavailable' : 'notify_main_failed'),
          error: error?.message || String(error),
        }
      }
    },
    async listPartners(signal) {
      return (await roster(signal)).map(partnerView).filter(row => row.id)
    },
    async ownerPartnerForAgent(agent, signal) {
      return ownerPartnerForAgent(agent, signal)
    },
    forAgent(agent) {
      const ownedTask = async (taskIdValue, signal) => {
        const partnerId = await ownerPartnerForAgent(agent, signal)
        if (!partnerId) return null
        const task = (await allTasks(signal)).find(row => row?.id === clean(taskIdValue, 240))
        return task && task.bot === partnerId ? task : null
      }
      return {
        async ownerPartnerId(signal) {
          return ownerPartnerForAgent(agent, signal)
        },
        async get(taskIdValue, signal) {
          return ownedTask(taskIdValue, signal)
        },
        async update(taskIdValue, patch = {}, signal) {
          const current = await ownedTask(taskIdValue, signal)
          if (!current) throw Object.assign(new Error('task not found for this partner'), { code: 'not_found' })
          if (current.closed || CLOSED_STATUSES.has(current.status)) {
            return { task: current, created: false, unchanged: true }
          }
          const applied = await admin.call(TASKS, {
            action: 'upsert',
            task: {
              id: current.id,
              ...(patch.title !== undefined ? { title: clean(patch.title, 200) } : {}),
              ...(patch.detail !== undefined ? { detail: clean(patch.detail, 8000) } : {}),
              ...(patch.status !== undefined ? { status: cleanStatus(patch.status, current.status) } : {}),
              ...(patch.reason !== undefined ? { reason: clean(patch.reason, 500) } : {}),
              ...(patch.payload !== undefined ? {
                payload: {
                  ...(current.payload && typeof current.payload === 'object' ? current.payload : {}),
                  ...cleanPayload(patch.payload),
                },
              } : {}),
            },
          }, signal)
          return { task: applied.task, created: false }
        },
      }
    },
  }
}
