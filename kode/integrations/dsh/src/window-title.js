/** Pure document.title resolution and sanitization for the DSH web client. */
export function createWindowTitleHelper() {
  const DEFAULT_WINDOW_TITLE = 'Kode'

  function cleanTitleText(raw) {
    if (typeof raw !== 'string') return ''
    return raw
      .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function sanitizeDocumentTitle(raw, fallback = DEFAULT_WINDOW_TITLE) {
    const cleaned = cleanTitleText(raw)
    return cleaned || cleanTitleText(fallback) || DEFAULT_WINDOW_TITLE
  }

  function defaultCleanSessionTitle(value, sessionId) {
    const trimmed = cleanTitleText(value)
    if (!trimmed || (sessionId != null && trimmed === String(sessionId))) return ''
    if (/^session-[0-9a-f-]+$/i.test(trimmed) || /^mobile-[0-9a-f]{8,}$/i.test(trimmed)) return ''
    return trimmed
  }

  function resolveBotForSession(botsData, sessionId, catalogById, botOfSession) {
    if (!sessionId) return undefined
    if (typeof botOfSession === 'function') {
      return botOfSession(botsData, sessionId, catalogById)
    }
    const bots = Array.isArray(botsData?.bots) ? botsData.bots : []
    if (!bots.length) return undefined
    const sid = String(sessionId)
    return bots.find(bot => bot?.main_session_id != null && String(bot.main_session_id) === sid)
      ?? bots.find(bot => Array.isArray(bot?.sessions) && bot.sessions.some(row => row?.id != null && String(row.id) === sid))
  }

  function resolveSessionTitle(sessionId, catalogRow, bot, cleanTitle) {
    const clean = typeof cleanTitle === 'function'
      ? value => cleanTitleText(cleanTitle(cleanTitleText(value), sessionId))
      : value => defaultCleanSessionTitle(value, sessionId)
    const sid = String(sessionId)
    const botSession = Array.isArray(bot?.sessions)
      ? bot.sessions.find(row => row?.id != null && String(row.id) === sid)
      : undefined
    const candidates = [
      catalogRow?.displayTitle,
      catalogRow?.title,
      catalogRow?.projections?.values?.title,
      botSession?.title,
    ]
    for (const candidate of candidates) {
      const resolved = clean(candidate)
      if (resolved) return resolved
    }
    return ''
  }

  /**
   * Resolve the browser/window title for the currently active DSH view:
   * - Active panel -> panel label (or fallback 'Kode')
   * - Partner main session -> bot.name
   * - Partner child session -> `${sessionTitle} · ${bot.name}` (fallback `bot.name` when no sessionTitle)
   * - Ordinary session -> `catalogRow.displayTitle || catalogRow.title`
   * - Empty / home -> 'Kode'
   */
  function resolveDocumentTitle({
    activePanelId = null,
    panelLabel = '',
    currentSessionId = undefined,
    botsData = null,
    catalogById = null,
    botOfSession = undefined,
    cleanSessionTitle = undefined,
    fallback = DEFAULT_WINDOW_TITLE,
  } = {}) {
    if (activePanelId) {
      return sanitizeDocumentTitle(panelLabel, fallback)
    }
    if (!currentSessionId) {
      return sanitizeDocumentTitle('', fallback)
    }
    const sid = String(currentSessionId)
    const catalogRow = catalogById && typeof catalogById === 'object' ? catalogById[sid] : undefined
    const bot = resolveBotForSession(botsData, sid, catalogById, botOfSession)
    const botName = cleanTitleText(bot?.name)
    if (bot && botName) {
      const isPartnerMain = bot.main_session_id != null && String(bot.main_session_id) === sid
      if (isPartnerMain) {
        return sanitizeDocumentTitle(botName, fallback)
      }
      const sessionTitle = resolveSessionTitle(sid, catalogRow, bot, cleanSessionTitle)
      return sanitizeDocumentTitle(sessionTitle ? `${sessionTitle} · ${botName}` : botName, fallback)
    }
    const sessionTitle = resolveSessionTitle(sid, catalogRow, null, cleanSessionTitle)
    return sanitizeDocumentTitle(sessionTitle, fallback)
  }

  return {
    DEFAULT_WINDOW_TITLE,
    sanitizeDocumentTitle,
    resolveDocumentTitle,
  }
}

export const windowTitleHelper = createWindowTitleHelper()
export const {
  DEFAULT_WINDOW_TITLE,
  sanitizeDocumentTitle,
  resolveDocumentTitle,
} = windowTitleHelper
