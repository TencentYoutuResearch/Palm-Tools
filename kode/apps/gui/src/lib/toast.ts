import { get, writable } from 'svelte/store'

export type ToastSeverity = 'info' | 'success' | 'warning' | 'error'
export type ToastStatus = 'running' | 'done' | 'awaiting' | 'failed' | 'system'
export type ToastSourceKind = 'partner' | 'subagent' | 'extension' | 'system'
export type ToastTextFormat = 'plain' | 'markdown'

export interface ToastAvatar {
  avatarId?: string | null
  imageUrl?: string | null
  backendKey?: string | null
}

export interface ToastInput {
  severity: ToastSeverity
  title: string
  detail?: string
  durationMs?: number
  format?: ToastTextFormat
  status?: ToastStatus
  avatar?: ToastAvatar
  sourceKind?: ToastSourceKind
  sourceLabel?: string
  botId?: string | null
  parentSessionId?: string | number | null
  parentSessionTitle?: string | null
  childSessionId?: string | number | null
  childSessionTitle?: string | null
  notificationId?: string | null
  notificationGroup?: string | null
  pauseOnHover?: boolean
  onClick?: () => void
}

export interface Toast extends ToastInput {
  id: number
  format: ToastTextFormat
  status: ToastStatus
  sourceKind: ToastSourceKind
  durationMs: number
  pauseOnHover: boolean
  createdAt: number
  expiresAt: number
  remainingMs: number
  paused: boolean
  pausedAt: number | null
}

export const MAX_TOASTS = 3

export const DEFAULT_DURATION_BY_STATUS: Record<ToastStatus, number> = {
  system: 3200,
  running: 3200,
  done: 5500,
  failed: 8000,
  awaiting: 10000,
}

export const toasts = writable<Toast[]>([])

let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()

export function hasToastAvatar(avatar?: ToastAvatar | null): boolean {
  if (!avatar) return false
  return Boolean(avatar.avatarId?.trim() || avatar.imageUrl?.trim() || avatar.backendKey?.trim())
}

export function resolveToastSourceKind(
  input: Pick<ToastInput, 'sourceKind' | 'botId' | 'parentSessionId' | 'childSessionId'>,
): ToastSourceKind {
  if (input.sourceKind) return input.sourceKind
  if (input.childSessionId != null) return 'subagent'
  if (input.botId || input.parentSessionId != null) return 'partner'
  return 'system'
}

export function resolveToastStatus(
  input: Pick<ToastInput, 'severity' | 'status' | 'sourceKind' | 'avatar' | 'botId' | 'parentSessionId'>,
): ToastStatus {
  if (input.status) return input.status
  switch (input.severity) {
    case 'success':
      return 'done'
    case 'warning':
      return 'awaiting'
    case 'error':
      return 'failed'
    case 'info':
    default: {
      const hasSessionContext = Boolean(
        input.sourceKind === 'partner' ||
        input.sourceKind === 'subagent' ||
        input.botId ||
        input.parentSessionId != null ||
        hasToastAvatar(input.avatar),
      )
      return hasSessionContext ? 'running' : 'system'
    }
  }
}

export function defaultDurationForStatus(status: ToastStatus): number {
  return DEFAULT_DURATION_BY_STATUS[status]
}

export function isToastClickable(
  toast: Pick<Toast, 'onClick' | 'parentSessionId' | 'botId'>,
): boolean {
  return Boolean(toast.onClick || toast.parentSessionId != null || toast.botId)
}

export function toastRemainingMs(toast: Pick<Toast, 'paused' | 'remainingMs' | 'expiresAt'>, now = Date.now()): number {
  if (toast.paused) return Math.max(0, toast.remainingMs)
  return Math.max(0, toast.expiresAt - now)
}

export function toastProgressPercent(
  toast: Pick<Toast, 'durationMs' | 'paused' | 'remainingMs' | 'expiresAt'>,
  now = Date.now(),
): number {
  if (toast.durationMs <= 0) return 0
  const remaining = toastRemainingMs(toast, now)
  return Math.max(0, Math.min(100, (remaining / toast.durationMs) * 100))
}

const IMAGE_URL_PATTERN = /^(?:data:image\/|https?:\/\/|asset:\/\/|tauri:\/\/|blob:|\/|\.\/)/i
const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|svg|gif)(?:[?#].*)?$/i
const ICON_PREFIX_PATTERN = /^(?:agent|icon|preset):(.+)$/i

function normalizeBackendKey(value?: string | null): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return trimmed.replace(/^builtin-/i, '') || null
}

/**
 * Convert a notification's raw `avatar` + `bot_agent_type` strings into a
 * structured `ToastAvatar` supporting the 4-level fallback chain.
 */
export function toastAvatarFromSpec(
  avatar?: string | null,
  agentType?: string | null,
): ToastAvatar | undefined {
  const backendKey = normalizeBackendKey(agentType)
  const raw = avatar?.trim() ?? ''
  if (raw) {
    const iconMatch = raw.match(ICON_PREFIX_PATTERN)
    if (iconMatch) {
      const resolvedKey = normalizeBackendKey(iconMatch[1]) ?? backendKey
      return resolvedKey ? { backendKey: resolvedKey } : undefined
    }
    if (IMAGE_URL_PATTERN.test(raw) || IMAGE_EXT_PATTERN.test(raw)) {
      return { imageUrl: raw, backendKey }
    }
    return { avatarId: raw, backendKey }
  }
  return backendKey ? { backendKey } : undefined
}

function clearTimer(id: number) {
  const existing = timers.get(id)
  if (existing) {
    clearTimeout(existing)
    timers.delete(id)
  }
}

function scheduleRemoval(id: number, delayMs: number) {
  // 现有同 id 定时器先清掉,避免重复触发
  clearTimer(id)
  const timer = setTimeout(() => {
    timers.delete(id)
    removeToast(id)
  }, Math.max(0, delayMs))
  timers.set(id, timer)
}

export function pushToast(input: ToastInput): number {
  const now = Date.now()
  const sourceKind = resolveToastSourceKind(input)
  const status = resolveToastStatus({ ...input, sourceKind })
  const duration = input.durationMs ?? defaultDurationForStatus(status)
  const pauseOnHover = input.pauseOnHover ?? true
  const toast: Toast = {
    ...input,
    id: nextId++,
    format: input.format ?? 'plain',
    status,
    sourceKind,
    durationMs: duration,
    pauseOnHover,
    createdAt: now,
    expiresAt: now + duration,
    remainingMs: duration,
    paused: false,
    pausedAt: null,
  }
  toasts.update((list) => {
    const next = [toast, ...list]
    while (next.length > MAX_TOASTS) {
      // 淘汰最老的:即 createdAt 最小的、列表末尾的
      const evicted = next.pop()
      if (evicted) clearTimer(evicted.id)
    }
    return next
  })
  scheduleRemoval(toast.id, duration)
  return toast.id
}

export function pauseToast(id: number, now = Date.now()): boolean {
  const current = get(toasts).find((t) => t.id === id)
  if (!current || !current.pauseOnHover || current.paused) return false
  clearTimer(id)
  const remainingMs = Math.max(0, current.expiresAt - now)
  toasts.update((list) =>
    list.map((t) =>
      t.id === id
        ? { ...t, paused: true, pausedAt: now, remainingMs }
        : t,
    ),
  )
  return true
}

export function resumeToast(id: number, now = Date.now()): boolean {
  const current = get(toasts).find((t) => t.id === id)
  if (!current || !current.paused) return false
  const remainingMs = Math.max(0, current.remainingMs)
  if (remainingMs <= 0) {
    removeToast(id)
    return true
  }
  const expiresAt = now + remainingMs
  toasts.update((list) =>
    list.map((t) =>
      t.id === id
        ? { ...t, paused: false, pausedAt: null, expiresAt, remainingMs }
        : t,
    ),
  )
  scheduleRemoval(id, remainingMs)
  return true
}

export function removeToast(id: number) {
  toasts.update((list) => list.filter((t) => t.id !== id))
  clearTimer(id)
}

export function dismissToastsByNotification(target: { id?: string | null; group?: string | null }): number {
  const id = typeof target.id === 'string' && target.id.trim() ? target.id.trim() : null
  const group = typeof target.group === 'string' && target.group.trim() ? target.group.trim() : null
  if (!id && !group) return 0
  let removed: number[] = []
  toasts.update((list) => {
    const keep: Toast[] = []
    for (const item of list) {
      const hit = id ? item.notificationId === id : item.notificationGroup === group
      if (hit) removed.push(item.id)
      else keep.push(item)
    }
    return keep
  })
  for (const tid of removed) clearTimer(tid)
  return removed.length
}

export function clearToasts() {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  toasts.set([])
}
