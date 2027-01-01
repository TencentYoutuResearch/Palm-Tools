  const createWindowTitleHelper = /* @windowTitle */ null
  const windowTitleHelper = typeof createWindowTitleHelper === 'function' ? createWindowTitleHelper() : null

  function resolveActivePanelTitle(activePanelId, slots, paSnap) {
    if (!activePanelId) return ''
    if (activePanelId === 'kode-pa') {
      const identity = typeof resolvePaIdentity === 'function'
        ? resolvePaIdentity(paSnap?.state, paSnap?.config)
        : null
      return identity?.name || ''
    }
    if (activePanelId === 'kode-bots') return kodeT('伙伴')
    if (activePanelId === 'kode-worktrees') return 'Worktree'
    const entry = slots?.entries?.('sidebar.panellist')?.find?.(item => item?.options?.id === activePanelId)
    const rawLabel = entry?.options?.label
    if (typeof rawLabel === 'function') {
      try {
        const resolved = rawLabel()
        if (typeof resolved === 'string' && resolved.trim()) return resolved
      } catch {}
    } else if (typeof rawLabel === 'string' && rawLabel.trim()) {
      return rawLabel
    }
    if (activePanelId === 'kode-activity') return kodeT('活动提醒')
    if (activePanelId === 'kode-memory') return kodeT('共享记忆')
    if (activePanelId === 'kode-hub') return kodeT('插件与技能')
    if (activePanelId === 'kode-resume') return kodeT('导入会话')
    return ''
  }

  function WindowTitleSync({ slots }) {
    const activePanelId = useActivePanelId()
    const currentSessionId = useCurrentSessionId()
    const hostState = typeof useTransportHostState === 'function' ? useTransportHostState() : null
    const currentHost = hostState?.current ?? transport?.current ?? 'local'
    const { data: botsData } = useBots(currentHost)
    const treeLinks = typeof useSessionTreeLinks === 'function' ? useSessionTreeLinks() : undefined
    const catalogById = typeof selectSessionOwnershipCatalog === 'function'
      ? useSessionCatalog(
        byId => selectSessionOwnershipCatalog(byId, currentSessionId, currentHost === 'local' ? treeLinks : []),
        sameSessionTitleOwnershipCatalog,
      )
      : useSessionCatalog()
    const paSnap = useSyncExternalStore(
      typeof subscribePaSummary === 'function' ? subscribePaSummary : emptyAvatarSubscribe,
      typeof getPaSummarySnapshot === 'function' ? getPaSummarySnapshot : () => null,
    )
    const localeRev = typeof useKodeLocale === 'function' ? useKodeLocale() : 0
    const panelSubscribe = useCallback(
      listener => (slots?.subscribe ? slots.subscribe('sidebar.panellist', listener) : () => {}),
      [slots],
    )
    const getPanelLabelSnapshot = useCallback(
      () => (activePanelId ? resolveActivePanelTitle(activePanelId, slots, paSnap) : ''),
      [activePanelId, slots, paSnap, localeRev],
    )
    const panelLabel = useSyncExternalStore(panelSubscribe, getPanelLabelSnapshot)
    const resolveBot = useCallback(
      (data, sid, byId) => (typeof botOfSession === 'function'
        ? botOfSession(data, sid, byId, currentHost === 'local' ? treeLinks : [])
        : undefined),
      [currentHost, treeLinks],
    )
    const nextTitle = windowTitleHelper
      ? windowTitleHelper.resolveDocumentTitle({
        activePanelId,
        panelLabel,
        currentSessionId,
        botsData,
        catalogById,
        botOfSession: resolveBot,
        cleanSessionTitle: typeof cleanSessionTitle === 'function' ? cleanSessionTitle : undefined,
      })
      : 'Kode'
    useEffect(() => {
      if (typeof document === 'undefined') return
      if (document.title !== nextTitle) document.title = nextTitle
    }, [nextTitle])
    return null
  }
