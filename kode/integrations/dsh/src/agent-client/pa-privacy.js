  const PA_PENDING_IDS_MAX_RETRIES = 4
  const PA_PENDING_IDS_BASE_DELAY_MS = 400
  const paPendingIdsRetry = { cursor: '', attempts: 0, timer: 0, watchers: 0 }

  // Only the PA header can switch between the durable and private contexts.
  function useSessionPaPrivacy(sessionId, sessions) {
    const directoryState = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const transportHost = useSyncExternalStore(
      useCallback(listener => (typeof transport === 'object' && transport?.subscribe ? transport.subscribe(listener) : () => {}), []),
      useCallback(() => (typeof transport === 'object' && typeof transport?.current === 'string' && transport.current ? transport.current : null), []),
    )
    const host = transportHost ?? directoryState?.current ?? 'local'
    const roster = typeof useBotsData === 'function' ? useBotsData() : (typeof botsSnapshot === 'object' ? botsSnapshot?.data : null)
    const treeLinks = typeof useSessionTreeLinks === 'function' ? useSessionTreeLinks() : (typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined)
    const hookCatalogById = typeof useSessionCatalog === 'function'
      ? (typeof selectSessionOwnershipCatalog === 'function'
        ? useSessionCatalog(
          byId => {
            const currentPa = typeof getPaSummarySnapshot === 'function'
              ? getPaSummarySnapshot()
              : (typeof paSummarySnap === 'object' ? paSummarySnap : null)
            return selectSessionOwnershipCatalog(byId, sessionId, treeLinks, {
              extraIds: [
                currentPa?.state?.pa_state?.active_session?.session_uuid,
                currentPa?.state?.pa_state?.active_session?.session_id,
                currentPa?.lastReceipt?.session?.session_uuid,
                currentPa?.lastReceipt?.session?.session_id,
              ],
            })
          },
          sameSessionOwnershipCatalog,
        )
        : useSessionCatalog())
      : null
    const catalogById = sessions?.list?.getSnapshot?.()?.byId ?? hookCatalogById
    const directorySessions = directoryState?.hosts?.find?.(item => item?.id === 'local')?.sessions
    const snap = usePaSummary()
    const [busy, setBusy] = useState(false)
    const context = {
      paState: snap.state,
      receipt: snap.lastReceipt,
      incognitoSessionId: snap.incognitoSessionId,
      incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
      host,
      roster,
      catalogById,
      treeLinks,
      directorySessions,
    }
    const sessionKind = resolvePaPrivacySessionKind(sessionId, context)
    const isPaSession = sessionKind !== null
    const isIncognito = sessionKind === 'incognito'


    const pendingRuntimeIds = Boolean(
      sessionId
      && host === 'local'
      && sessionKind === null
      && !isPartnerOwnedSession(sessionId, context)
      && !snap.unavailable
      && snap.state?.pa_state?.active_runtime_ids_pending === true,
    )
    const pendingCursor = pendingRuntimeIds
      ? (normalizePaSessionId(snap.state?.pa_state?.active_session_cursor) ?? '')
      : ''

    useEffect(() => {
      if (!pendingCursor || typeof refreshPaSummary !== 'function') {
        if (!snap.state?.pa_state?.active_runtime_ids_pending) {
          if (paPendingIdsRetry.timer) {
            clearTimeout(paPendingIdsRetry.timer)
            paPendingIdsRetry.timer = 0
          }
          paPendingIdsRetry.cursor = ''
          paPendingIdsRetry.attempts = 0
        }
        return undefined
      }
      if (paPendingIdsRetry.cursor !== pendingCursor) {
        if (paPendingIdsRetry.timer) {
          clearTimeout(paPendingIdsRetry.timer)
          paPendingIdsRetry.timer = 0
        }
        paPendingIdsRetry.cursor = pendingCursor
        paPendingIdsRetry.attempts = 0
      }
      paPendingIdsRetry.watchers += 1
      if (!paPendingIdsRetry.timer && paPendingIdsRetry.attempts < PA_PENDING_IDS_MAX_RETRIES) {
        const delay = PA_PENDING_IDS_BASE_DELAY_MS * (2 ** paPendingIdsRetry.attempts)
        const timer = setTimeout(() => {
          paPendingIdsRetry.timer = 0
          paPendingIdsRetry.attempts += 1
          void refreshPaSummary()
        }, delay)
        timer?.unref?.()
        paPendingIdsRetry.timer = timer
      }
      return () => {
        paPendingIdsRetry.watchers = Math.max(0, paPendingIdsRetry.watchers - 1)
        if (paPendingIdsRetry.watchers === 0 && paPendingIdsRetry.timer) {
          clearTimeout(paPendingIdsRetry.timer)
          paPendingIdsRetry.timer = 0
        }
      }
    }, [pendingCursor, snap.state])

    const toggle = async () => {
      if (!sessionKind || busy || snap.unavailable) return
      setBusy(true)
      try {
        if (isIncognito) {
          const main = paMainRuntime(snap, catalogById)
          if (!main || !snap.incognitoSessionId) throw new Error(kodeT('服务暂不可用'))
          await openBotChat(main)
          await closePaPrivate(snap.incognitoSessionId)
        } else {
          if (!snap.incognitoSessionId) {
            const { data } = await paRequest('/incognito', { method: 'POST' })
            if (!data?.incognito_session_id) throw new Error(kodeT('服务暂不可用'))
            publishPaSummary({ incognitoSessionId: String(data.incognito_session_id),
              incognitoRuntimeSessionId: data.incognito_runtime_session_id || null })
            if (data.incognito_runtime_session_id && !data.incognito_runtime_session_id.startsWith('kode:runtime:gui:')) window.addEventListener?.('pagehide', releasePaPrivate, { once: true })
          }
          const target = paSummarySnap.incognitoRuntimeSessionId
          if (target && typeof openBotChat === 'function') await openBotChat(target)
          else {
            requestedPaTab = 'chat'
            openPaPage?.()
          }
        }
      } catch (error) {
        showPeerNavigationError(paErrorMessage(error, kodeT))
      } finally { setBusy(false) }
    }
    return { isPaSession, isIncognito, busy, unavailable: snap.unavailable, toggle }
  }

  function releasePaPrivate() {
    if (paSummarySnap.incognitoSessionId) void closePaPrivate(paSummarySnap.incognitoSessionId).catch(() => {})
  }

  async function closePaPrivate(id) {
    await paRequest('/incognito/' + encodeURIComponent(id), { method: 'DELETE', keepalive: true })
    if (paSummarySnap.incognitoSessionId === id) publishPaSummary({ incognitoSessionId: null, incognitoRuntimeSessionId: null })
    window.removeEventListener?.('pagehide', releasePaPrivate)
  }

  function SessionPaPrivacyAction({ sessionId, sessions }) {
    const { isPaSession, isIncognito, busy, unavailable, toggle } = useSessionPaPrivacy(sessionId, sessions)
    if (!sessionId || !isPaSession || unavailable) return null
    const title = isIncognito ? kodeT('退出无痕会话并返回主线（临时记录将被清除）') : kodeT('无痕会话')
    return h('button', {
      type: 'button', className: 'kode-pa-privacy-pill', title, 'aria-label': title,
      'aria-pressed': isIncognito, disabled: busy, onClick: toggle,
      style: { width: 30, height: 30, padding: 0, justifyContent: 'center', background: isIncognito ? 'rgba(155, 112, 244, .18)' : 'transparent' },
    }, h(IconEyeOffOutlineRegular, { size: 16 }))
  }
