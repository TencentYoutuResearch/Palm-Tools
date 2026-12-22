import {
  findGalleryAvatar,
  getCachedGalleryAvatarFrame,
  resolveGalleryAvatarFallback,
  type AvatarStatus,
} from './avatars.ts'
import { backendIconProfile } from './backend_icons.ts'
import type { AvatarLibrary } from './ipc.ts'
import {
  TOAST_TITLE_MAX_LENGTH,
  formatToastSingleLine,
  isSafeToastAvatarDataUrl,
  toastRemainingMs,
  type Toast,
  type ToastSeverity,
  type ToastStatus,
} from './toast.ts'
import { toastMarkdownToPlainText } from './toast_markdown.ts'

export const EMBED_TOAST_TITLE_MAX_LENGTH = TOAST_TITLE_MAX_LENGTH
export const EMBED_TOAST_DETAIL_MAX_LENGTH = 100

export type EmbedToastTheme = 'dark' | 'light'

export interface EmbedToastTarget {
  extension: string
  view: { id: string }
}

export interface EmbedToastPayload {
  type: 'toast'
  id: number
  severity: ToastSeverity
  status: ToastStatus
  title: string
  detail: string
  sourceLabel?: string
  avatarDataUrl: string | null
  durationMs: number
  theme: EmbedToastTheme
}

export interface EmbedToastDismissPayload {
  type: 'toast-dismiss'
  id: number
}

export type EmbedToastMessage = EmbedToastPayload | EmbedToastDismissPayload

export function toastStatusToAvatarStatus(status: ToastStatus): AvatarStatus {
  switch (status) {
    case 'running':
      return 'running'
    case 'awaiting':
      return 'awaiting'
    case 'failed':
      return 'error'
    case 'done':
    case 'system':
    default:
      return 'idle'
  }
}

export function formatEmbedToastDetail(
  toast: Pick<Toast, 'detail' | 'format'>,
  limit = EMBED_TOAST_DETAIL_MAX_LENGTH,
): string {
  const raw = toast.detail?.trim() ?? ''
  if (!raw) return ''
  if (toast.format === 'markdown') {
    const plain = toastMarkdownToPlainText(raw)
    return formatToastSingleLine(plain, limit)
  }
  return formatToastSingleLine(raw, limit)
}

/**
 * Look up a safe base64 raster avatar frame from the in-memory `AvatarLibrary`.
 */
export function findLibraryAvatarFrame(
  library: AvatarLibrary,
  avatarId: string | null | undefined,
  status: ToastStatus,
): string | null {
  const id = avatarId?.trim()
  if (!id) return null
  const gallerySet = findGalleryAvatar(library, id)
  const canonicalId = gallerySet?.name ?? id
  const avatarStatus = toastStatusToAvatarStatus(status)
  const statusSet = (library[avatarStatus] ?? []).find(
    (set) => set.name === canonicalId || set.name.startsWith(canonicalId + '/'),
  )
  const statusFrame = statusSet?.frames.find((frame) => isSafeToastAvatarDataUrl(frame))
  if (statusFrame) return statusFrame.trim()
  const galleryFrame = gallerySet?.frames.find((frame) => isSafeToastAvatarDataUrl(frame))
  if (galleryFrame) return galleryFrame.trim()
  return null
}

const MAX_BACKEND_ICON_CACHE = 32
const backendIconDataUrlCache = new Map<string, string | null>()
const pendingBackendIconLookups = new Map<string, Promise<string | null>>()

function setCachedBackendIcon(asset: string, value: string | null) {
  if (backendIconDataUrlCache.has(asset)) backendIconDataUrlCache.delete(asset)
  backendIconDataUrlCache.set(asset, value)
  while (backendIconDataUrlCache.size > MAX_BACKEND_ICON_CACHE) {
    const oldest = backendIconDataUrlCache.keys().next().value
    if (oldest === undefined) break
    backendIconDataUrlCache.delete(oldest)
  }
}

export function getCachedBackendIconDataUrl(backendKey?: string | null): string | null | undefined {
  const key = backendKey?.trim()
  if (!key) return null
  const profile = backendIconProfile(key)
  if (!profile.asset) return null
  const cacheKey = `${profile.asset}:${profile.monochrome ? (profile.tint ?? '') : ''}`
  if (!backendIconDataUrlCache.has(cacheKey)) return undefined
  return backendIconDataUrlCache.get(cacheKey) ?? null
}

export function clearBackendIconDataUrlCache() {
  backendIconDataUrlCache.clear()
  pendingBackendIconLookups.clear()
}

/**
 * Convert a bundled `/backend-icons/<asset>.png` into a self-contained
 * `data:image/png;base64,...` URL so embedded cross-origin views (DSH) can render it.
 * Only attempts conversion when `backendIconProfile(backendKey).asset` exists.
 */
export async function resolveBackendIconDataUrl(backendKey?: string | null): Promise<string | null> {
  const key = backendKey?.trim()
  if (!key) return null
  const profile = backendIconProfile(key)
  if (!profile.asset) return null

  const cacheKey = `${profile.asset}:${profile.monochrome ? (profile.tint ?? '') : ''}`
  if (backendIconDataUrlCache.has(cacheKey)) {
    return backendIconDataUrlCache.get(cacheKey) ?? null
  }
  const inFlight = pendingBackendIconLookups.get(cacheKey)
  if (inFlight) return inFlight

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null
  }

  const lookup = (async (): Promise<string | null> => {
    try {
      const image = new Image()
      image.src = `/backend-icons/${profile.asset}.png`
      await image.decode()
      const size = 64
      const pad = 10
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const maxDim = Math.max(image.naturalWidth || 1, image.naturalHeight || 1)
      const drawMax = size - pad * 2
      const w = (image.naturalWidth || drawMax) * (drawMax / maxDim)
      const h = (image.naturalHeight || drawMax) * (drawMax / maxDim)
      const x = (size - w) / 2
      const y = (size - h) / 2
      ctx.drawImage(image, x, y, w, h)
      if (profile.monochrome) {
        ctx.globalCompositeOperation = 'source-in'
        ctx.fillStyle = profile.tint ?? '#8a95ab'
        ctx.fillRect(0, 0, size, size)
      }
      const dataUrl = canvas.toDataURL('image/png')
      const safe = isSafeToastAvatarDataUrl(dataUrl) ? dataUrl : null
      setCachedBackendIcon(cacheKey, safe)
      return safe
    } catch {
      return null
    } finally {
      pendingBackendIconLookups.delete(cacheKey)
    }
  })()

  pendingBackendIconLookups.set(cacheKey, lookup)
  return lookup
}

export function resolveSyncEmbedToastAvatar(
  toast: Pick<Toast, 'avatar' | 'status'>,
  library: AvatarLibrary,
  getCachedGallery: (avatarId: string) => string | null | undefined = getCachedGalleryAvatarFrame,
  getCachedBackend: (backendKey: string) => string | null | undefined = getCachedBackendIconDataUrl,
): string | null {
  const avatar = toast.avatar
  if (!avatar) return null
  if (isSafeToastAvatarDataUrl(avatar.imageUrl)) {
    return avatar.imageUrl.trim()
  }
  const avatarId = avatar.avatarId?.trim()
  if (avatarId) {
    const libraryFrame = findLibraryAvatarFrame(library, avatarId, toast.status)
    if (libraryFrame) return libraryFrame
    const cachedGallery = getCachedGallery(avatarId)
    if (isSafeToastAvatarDataUrl(cachedGallery)) return cachedGallery.trim()
    // If gallery fallback hasn't been attempted yet, don't eagerly substitute backend icon
    // synchronously while gallery lookup is still pending.
    if (cachedGallery === undefined) return null
  }
  const backendKey = avatar.backendKey?.trim()
  if (backendKey) {
    const cachedBackend = getCachedBackend(backendKey)
    if (isSafeToastAvatarDataUrl(cachedBackend)) return cachedBackend.trim()
  }
  return null
}

export function buildEmbedToastPayload(
  toast: Toast,
  options: {
    theme: EmbedToastTheme
    avatarDataUrl?: string | null
    now?: number
  },
): EmbedToastPayload {
  const now = options.now ?? Date.now()
  const title = formatToastSingleLine(toast.title, EMBED_TOAST_TITLE_MAX_LENGTH)
  const detail = formatEmbedToastDetail(toast, EMBED_TOAST_DETAIL_MAX_LENGTH)
  const sourceLabel = toast.sourceLabel
    ? formatToastSingleLine(toast.sourceLabel, EMBED_TOAST_TITLE_MAX_LENGTH) || undefined
    : undefined
  const avatarDataUrl = isSafeToastAvatarDataUrl(options.avatarDataUrl)
    ? options.avatarDataUrl.trim()
    : null
  return {
    type: 'toast',
    id: toast.id,
    severity: toast.severity,
    status: toast.status,
    title,
    detail,
    ...(sourceLabel ? { sourceLabel } : {}),
    avatarDataUrl,
    durationMs: Math.max(1500, toastRemainingMs(toast, now)),
    theme: options.theme,
  }
}

export interface EmbedToastForwarderDeps {
  postToView: (extension: string, viewId: string, message: Record<string, unknown>) => Promise<unknown> | void
  resolveGalleryAvatar?: (avatarId: string) => Promise<string | null>
  getCachedGalleryAvatar?: (avatarId: string) => string | null | undefined
  resolveBackendIcon?: (backendKey: string) => Promise<string | null>
  getCachedBackendIcon?: (backendKey: string) => string | null | undefined
  now?: () => number
}

export function createEmbedToastForwarder(deps: EmbedToastForwarderDeps) {
  const resolveGallery = deps.resolveGalleryAvatar ?? resolveGalleryAvatarFallback
  const getCachedGallery = deps.getCachedGalleryAvatar ?? getCachedGalleryAvatarFrame
  const resolveBackend = deps.resolveBackendIcon ?? resolveBackendIconDataUrl
  const getCachedBackend = deps.getCachedBackendIcon ?? getCachedBackendIconDataUrl
  const now = deps.now ?? Date.now

  let activeTargetKey: string | null = null
  let latestTheme: EmbedToastTheme = 'light'
  const forwarded = new Map<number, string>()
  const latestById = new Map<number, Toast>()
  const pendingLookups = new Set<number>()

  function post(target: EmbedToastTarget, message: EmbedToastMessage) {
    try {
      const res = deps.postToView(target.extension, target.view.id, message as unknown as Record<string, unknown>)
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {})
      }
    } catch {
      // Ignore post errors if the native view is tearing down.
    }
  }

  function reset() {
    activeTargetKey = null
    forwarded.clear()
    latestById.clear()
    pendingLookups.clear()
  }

  function sync(
    list: Toast[],
    target: EmbedToastTarget | null,
    active: boolean,
    theme: EmbedToastTheme,
    library: AvatarLibrary,
  ) {
    latestTheme = theme
    const currentIds = new Set(list.map((t) => t.id))

    if (!active || !target) {
      // Keep dismissing removed toasts if we still have a target handle, and prune tracked state.
      for (const id of [...forwarded.keys()]) {
        if (!currentIds.has(id)) {
          forwarded.delete(id)
          latestById.delete(id)
          pendingLookups.delete(id)
          if (target) post(target, { type: 'toast-dismiss', id })
        }
      }
      return
    }

    const targetKey = `${target.extension}:${target.view.id}`
    if (activeTargetKey !== null && activeTargetKey !== targetKey) {
      forwarded.clear()
      latestById.clear()
      pendingLookups.clear()
    }
    activeTargetKey = targetKey

    // 1. Notify the embedded view about any toasts removed or evicted from `$toasts`.
    for (const id of [...forwarded.keys()]) {
      if (!currentIds.has(id)) {
        forwarded.delete(id)
        latestById.delete(id)
        pendingLookups.delete(id)
        post(target, { type: 'toast-dismiss', id })
      }
    }

    // 2. Forward new toasts (or avatar upgrades) in chronological order (oldest -> newest).
    for (const toast of [...list].reverse()) {
      latestById.set(toast.id, toast)
      const syncAvatar = resolveSyncEmbedToastAvatar(toast, library, getCachedGallery, getCachedBackend)
      const signature = `${toast.id}:${syncAvatar ?? ''}`

      if (forwarded.get(toast.id) !== signature) {
        forwarded.set(toast.id, signature)
        post(target, buildEmbedToastPayload(toast, {
          theme,
          avatarDataUrl: syncAvatar,
          now: now(),
        }))
      }

      if (syncAvatar || pendingLookups.has(toast.id)) continue

      const avatarId = toast.avatar?.avatarId?.trim() || ''
      const backendKey = toast.avatar?.backendKey?.trim() || ''
      const shouldTryGallery = Boolean(avatarId) && getCachedGallery(avatarId) === undefined
      const shouldTryBackend =
        Boolean(backendKey) &&
        Boolean(backendIconProfile(backendKey).asset) &&
        getCachedBackend(backendKey) === undefined

      if (!shouldTryGallery && !shouldTryBackend) continue

      const toastId = toast.id
      const capturedTargetKey = targetKey
      pendingLookups.add(toastId)

      void (async () => {
        try {
          let resolved: string | null = null
          if (shouldTryGallery) {
            const galleryUrl = await resolveGallery(avatarId)
            if (isSafeToastAvatarDataUrl(galleryUrl)) resolved = galleryUrl.trim()
          }
          if (!resolved && backendKey && backendIconProfile(backendKey).asset) {
            const cachedBackend = getCachedBackend(backendKey)
            if (isSafeToastAvatarDataUrl(cachedBackend)) {
              resolved = cachedBackend.trim()
            } else if (cachedBackend === undefined) {
              const iconUrl = await resolveBackend(backendKey)
              if (isSafeToastAvatarDataUrl(iconUrl)) resolved = iconUrl.trim()
            }
          }
          if (!resolved) return
          if (activeTargetKey !== capturedTargetKey || !forwarded.has(toastId)) return
          const nextSignature = `${toastId}:${resolved}`
          if (forwarded.get(toastId) === nextSignature) return
          const latestToast = latestById.get(toastId) ?? toast
          forwarded.set(toastId, nextSignature)
          post(target, buildEmbedToastPayload(latestToast, {
            theme: latestTheme,
            avatarDataUrl: resolved,
            now: now(),
          }))
        } finally {
          pendingLookups.delete(toastId)
        }
      })()
    }
  }

  return { sync, reset }
}
