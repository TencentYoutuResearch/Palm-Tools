/**
 * Partner ("伙伴") notifications on the GUI side: routing a native
 * notification click to the bot's current main session, and keeping each
 * bot's unread count in step with the backend's absolute values.
 *
 * The click event only wakes the webview; the queue drained through
 * `take_bot_notification_clicks` is the authority, and a queued
 * `session_id` is a hint that may already be stale — the bot id decides.
 */
export interface BotNotificationClick {
  bot: string
  session_id: string | null
  notification_id: string
}

export interface BotUnreadCarrier {
  id: string
  notification_unread?: number
}

export type BotNotificationUiMessage =
  | { type: 'bot-notifications-updated'; extension: 'kode'; bot: string; notification_unread: number }
  | { type: 'bot-notifications-snapshot'; extension: 'kode'; unread_by_bot: Record<string, number> }

export function isBotNotificationUiMessage(
  message: { type?: unknown; extension?: unknown } | null | undefined,
): message is BotNotificationUiMessage {
  if (!message || message.extension !== 'kode') return false
  return message.type === 'bot-notifications-updated' || message.type === 'bot-notifications-snapshot'
}

function unreadCount(value: unknown): number {
  const count = Number(value)
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
}

/**
 * Absolute writes: an update carries one bot's current count, a snapshot the
 * whole dictionary (a bot it does not list has no unread notifications).
 */
export function applyBotNotificationUi<T extends BotUnreadCarrier>(
  bots: readonly T[],
  message: BotNotificationUiMessage,
): T[] {
  if (message.type === 'bot-notifications-updated') {
    const unread = unreadCount(message.notification_unread)
    return bots.map((bot) => (bot.id === message.bot ? { ...bot, notification_unread: unread } : bot))
  }
  const byBot = message.unread_by_bot ?? {}
  return bots.map((bot) => ({ ...bot, notification_unread: unreadCount(byBot[bot.id]) }))
}

export interface BotNotificationTab {
  guiRuntimeSessionId?: string | null
  id: number
  sessionId?: string | null
  dshSessionId?: string | null
}

/** The bot a click belongs to, by id — never by the possibly stale `session_id`. */
export function notificationBot<T extends { id: string }>(bots: readonly T[], click: BotNotificationClick): T | null {
  return bots.find((bot) => bot.id === click.bot) ?? null
}

/** The open tab that currently hosts the bot's main session, if any. */
export function botMainSessionTab<T extends BotNotificationTab>(
  tabs: readonly T[],
  mainSessionIds: readonly string[],
): T | null {
  if (mainSessionIds.length === 0) return null
  return tabs.find((tab) => [tab.dshSessionId, tab.sessionId, tab.guiRuntimeSessionId].some((key) => Boolean(key) && mainSessionIds.includes(key!))) ?? null
}

export interface BotNotificationClickDeps {
  /** Register the wake-up listener; its payload is only a hint, never the route. */
  listen: (cb: (click: BotNotificationClick) => void) => Promise<(() => void) | void>
  /** Drain the queue the backend filled before and while the webview was loading. */
  takeClicks: () => Promise<BotNotificationClick[]>
  /** Open or switch to the bot's current main session; true only once it is on screen. */
  open: (click: BotNotificationClick) => Promise<boolean>
  /** Clear every unread notification of that bot. */
  markRead: (bot: string) => Promise<void>
  onError?: (error: unknown) => void
}

/**
 * Register first, then drain — a click can land before the webview loads, and
 * the event alone would lose it. Every drain goes through the queue, so the
 * stale `session_id` of a queued click never decides where we go.
 */
export async function startBotNotificationClicks(deps: BotNotificationClickDeps): Promise<() => void> {
  let stopped = false
  let chain: Promise<void> = Promise.resolve()
  const drain = (): Promise<void> => {
    chain = chain.then(async () => {
      if (stopped) return
      let clicks: BotNotificationClick[]
      try {
        clicks = await deps.takeClicks()
      } catch (error) {
        deps.onError?.(error)
        return
      }
      for (const click of clicks) {
        if (stopped) return
        let opened = false
        try {
          opened = await deps.open(click)
        } catch (error) {
          deps.onError?.(error)
        }
        // Only a session that is really on screen may clear the bot's unread.
        if (!opened) continue
        try {
          await deps.markRead(click.bot)
        } catch (error) {
          deps.onError?.(error)
        }
      }
    })
    return chain
  }
  const unlisten = await deps.listen(() => {
    void drain()
  })
  await drain()
  return () => {
    stopped = true
    if (typeof unlisten === 'function') unlisten()
  }
}
