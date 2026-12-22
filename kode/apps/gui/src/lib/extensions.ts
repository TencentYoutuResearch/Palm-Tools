/**
 * Kode extensions on the frontend: the installed list (live, follows
 * `extensions-changed`) and the session views they contribute.
 *
 * A session view belongs to a workbench runtime (dsh). Tabs hosted by that
 * runtime render in the view's native webview; PTY tabs of the view's
 * backends can be switched into the runtime and back (see runtime_switch.ts).
 */
import { derived, get, writable } from 'svelte/store'
import { notifyBotOnDesktop } from './bot_report_notification.ts'
import {
  TOAST_DETAIL_MAX_LENGTH,
  TOAST_MARKDOWN_INPUT_MAX_LENGTH,
  TOAST_TITLE_MAX_LENGTH,
  boundToastMarkdownInput,
  clipToastText,
  dismissToastsByNotification,
  formatToastSingleLine,
  pushToast,
  resolveToastStatus,
  toastAvatarFromSpec,
  type ToastInput,
} from './toast.ts'
import { toastMarkdownToPlainText } from './toast_markdown.ts'
import { isBotNotificationUiMessage, type BotNotificationUiMessage } from './bot_notifications.ts'
import { extensionIpc, type ExtensionInfo, type ExtensionPanel, type ExtensionUiMessage, type ExtensionProgress, type ExtensionSessionView, type ExtensionViewAction } from './ipc.ts'

export const extensions = writable<ExtensionInfo[]>([])
/** Latest startup progress per extension, cleared once its backend runs. */
export const extensionProgress = writable<Record<string, ExtensionProgress>>({})

export type SessionViewTarget = {
  extension: string
  extensionName: string
  view: ExtensionSessionView
}

export const sessionViews = derived(extensions, (list): SessionViewTarget[] =>
  list
    .filter((ext) => ext.enabled && ext.compatible !== false && !ext.error && ext.manifest)
    .flatMap((ext) =>
      ext.manifest!.contributes.sessionViews.map((view) => ({
        extension: ext.id,
        extensionName: ext.manifest!.name,
        view,
      })),
    ),
)

/** Anything Kode hosts in a native extension webview. */
export type ViewTarget = {
  extension: string
  extensionName: string
  view: { id: string; title: string }
}

export type PanelTarget = {
  extension: string
  extensionName: string
  view: ExtensionPanel
}

export const panels = derived(extensions, (list): PanelTarget[] =>
  list
    .filter((ext) => ext.enabled && !ext.error && ext.manifest)
    .flatMap((ext) =>
      (ext.manifest!.contributes.panels ?? []).map((view) => ({
        extension: ext.id,
        extensionName: ext.manifest!.name,
        view,
      })),
    ),
)

export const panelKey = (target: { extension: string; view: { id: string } }) => `${target.extension}:${target.view.id}`

/** Unread-style counts a panel page reports through `kodeHost.request('badge')`. */
export const panelBadges = writable<Record<string, number>>({})

export function viewForRuntime(views: SessionViewTarget[], runtime: string | undefined): SessionViewTarget | null {
  if (!runtime) return null
  return views.find((target) => target.view.runtime === runtime) ?? null
}

export function viewForBackend(views: SessionViewTarget[], backendKey: string): SessionViewTarget | null {
  return views.find((target) => target.view.runtime && target.view.backends.includes(backendKey)) ?? null
}

export async function refreshExtensions(): Promise<void> {
  extensions.set(await extensionIpc.list())
}

let watching = false
export async function startExtensionWatch(onViewAction: (action: ExtensionViewAction) => void): Promise<void> {
  if (watching) return refreshExtensions()
  // A failed subscription can be retried without duplicate handlers.
  const cleanup: (() => void)[] = []
  try {
    cleanup.push(await extensionIpc.onProgress((progress) =>
      extensionProgress.update((all) => ({ ...all, [progress.id]: progress }))))
    cleanup.push(await extensionIpc.onChanged(() => {
      void refreshExtensions()
        .then(() => {
          const running = new Set(get(extensions).filter((ext) => ext.running).map((ext) => ext.id))
          extensionProgress.update((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !running.has(id))))
        })
        .catch((error) => console.warn('extensions refresh failed:', error))
    }))
    cleanup.push(await extensionIpc.onViewAction(onViewAction))
    cleanup.push(await extensionIpc.onUi(onUiMessage))
    watching = true
  } catch (error) {
    for (const unsubscribe of cleanup) unsubscribe()
    throw error
  }
  // The engine returns its first registry after bundled upgrades settle.
  // A retry after an I/O failure re-reads it without subscribing twice.
  await refreshExtensions()
}

/** Badges go to the rail (and dsh's sidebar); notifications become toasts
 *  named after the extension, and only for enabled extensions. Extension id
 *  `kode` is reserved for Kode's own notices. */
type BotNotificationListener = (message: BotNotificationUiMessage) => void
const botNotificationListeners = new Set<BotNotificationListener>()

/** Absolute unread counts for the bots, as the backend publishes them. */
export function onBotNotifications(cb: BotNotificationListener): () => void {
  botNotificationListeners.add(cb)
  return () => botNotificationListeners.delete(cb)
}

export function buildKodeNotifyToast(
  message: Extract<ExtensionUiMessage, { type: 'notify' }>,
): ToastInput {
  const avatar = toastAvatarFromSpec(message.avatar, message.bot_agent_type)
  const sourceKind = message.bot_id ? 'partner' : 'system'
  const status = resolveToastStatus({
    severity: message.severity,
    sourceKind,
    avatar,
    botId: message.bot_id ?? null,
  })
  const notificationGroup = message.group?.trim() || (message.bot_id ? `bot:${message.bot_id}` : undefined)
  const notificationId = message.id?.trim() || undefined
  const semanticTitle = formatToastSingleLine(message.subtitle?.trim() || message.title, TOAST_TITLE_MAX_LENGTH)
  const sourceLabel = message.bot_name?.trim()
    ? formatToastSingleLine(message.bot_name.trim(), TOAST_TITLE_MAX_LENGTH)
    : undefined
  const boundedBody = message.body?.trim()
    ? boundToastMarkdownInput(message.body, TOAST_MARKDOWN_INPUT_MAX_LENGTH)
    : ''
  const detail = (boundedBody && toastMarkdownToPlainText(boundedBody))
    ? boundedBody
    : (message.body_plain?.trim()
      ? clipToastText(message.body_plain, TOAST_DETAIL_MAX_LENGTH)
      : undefined)
  return {
    severity: message.severity,
    format: 'markdown',
    status,
    title: semanticTitle,
    detail,
    avatar,
    sourceKind,
    sourceLabel,
    botId: message.bot_id ?? null,
    ...(notificationId ? { notificationId } : {}),
    ...(notificationGroup ? { notificationGroup } : {}),
  }
}

export function handleKodeNotificationClose(message: Extract<ExtensionUiMessage, { type: 'notification-close' }>): number {
  const hasTarget = Object.prototype.hasOwnProperty.call(message, 'target_id')
  if (hasTarget) {
    if (typeof message.target_id !== 'string' || !message.target_id.trim()) return 0
    return dismissToastsByNotification({ id: message.target_id })
  }
  const group = typeof message.group === 'string' && message.group.trim()
    ? message.group.trim()
    : (typeof message.bot === 'string' && message.bot.trim() ? `bot:${message.bot.trim()}` : null)
  return group ? dismissToastsByNotification({ group }) : 0
}

let desktopTargetVisibilityCheck: ((sessionId: string | number) => boolean) | undefined

export function setDesktopNotificationVisibilityCheck(
  check?: (sessionId: string | number) => boolean,
) {
  desktopTargetVisibilityCheck = check
}

function onUiMessage(message: ExtensionUiMessage) {
  // Absolute unread counts for the bots ride the same feed as the notices.
  if (isBotNotificationUiMessage(message)) {
    for (const listener of botNotificationListeners) listener(message)
    return
  }
  // Kode's own notices (a bot's watch run finished or needs you).
  if (message.extension === 'kode') {
    if (message.type === 'notify') {
      if (!message.desktop_only) pushToast(buildKodeNotifyToast(message))
      if (message.bot_id) void notifyBotOnDesktop(message, desktopTargetVisibilityCheck).catch((error) => console.warn('Desktop bot notification failed:', error))
    } else if (message.type === 'notification-close') {
      handleKodeNotificationClose(message)
    }
    return
  }
  const ext = get(extensions).find((e) => e.id === message.extension && e.enabled)
  if (!ext) return
  if (message.type === 'badge') {
    if (!(ext.manifest?.contributes.panels ?? []).some((p) => p.id === message.panel)) return
    panelBadges.update((all) => ({ ...all, [`${message.extension}:${message.panel}`]: message.count }))
  } else if (message.type === 'notify') {
    pushToast({
      severity: message.severity,
      title: `${ext.manifest?.name ?? ext.id} · ${message.title}`,
      detail: message.body || undefined,
      durationMs: 6000,
      sourceKind: 'extension',
      sourceLabel: ext.manifest?.name ?? ext.id,
    })
  }
}
