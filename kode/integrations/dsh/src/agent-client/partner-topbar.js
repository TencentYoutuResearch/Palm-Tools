  // Genre II · Plan A Liquid Glass floating true dual-island topbar for partner conversations.
  const createPartnerTopbarLayout = /* @partnerTopbarLayout */ null
  const partnerTopbarLayout = typeof createPartnerTopbarLayout === 'function' ? createPartnerTopbarLayout() : null

  const PARTNER_TOPBAR_OVERFLOW_ICON = h('svg', {
    className: 'kode-pg-ic',
    viewBox: '0 0 16 16',
    fill: 'currentColor',
    'aria-hidden': true,
  },
    h('circle', { cx: '3.6', cy: '8', r: '1.2' }),
    h('circle', { cx: '8', cy: '8', r: '1.2' }),
    h('circle', { cx: '12.4', cy: '8', r: '1.2' }))

  const PARTNER_TOPBAR_TOOLS_ICON = h('svg', {
    className: 'kode-pg-ic',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.45',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('path', { d: 'M3 4.5h10M3 8h10M3 11.5h10' }),
    h('circle', { cx: '6', cy: '4.5', r: '1.2', fill: 'currentColor', stroke: 'none' }),
    h('circle', { cx: '10.5', cy: '8', r: '1.2', fill: 'currentColor', stroke: 'none' }),
    h('circle', { cx: '7.5', cy: '11.5', r: '1.2', fill: 'currentColor', stroke: 'none' }))

  function usePartnerSessionHeaderMenu(sessionId, open) {
    const menus = avatarContext?.get?.('contextMenus')
    const canResolve = Boolean(typeof menus?.resolve === 'function')
    const [items, setItems] = useState([])
    const bindingRef = useRef(null)
    useEffect(() => {
      if (!open || !sessionId || !canResolve || !partnerTopbarLayout?.bindSessionHeaderMenu) {
        bindingRef.current = null
        setItems([])
        return
      }
      const binding = partnerTopbarLayout.bindSessionHeaderMenu(menus, sessionId, setItems)
      bindingRef.current = binding
      return () => {
        if (bindingRef.current === binding) bindingRef.current = null
        binding.dispose()
      }
    }, [open, sessionId, canResolve, menus])
    const selectItem = useCallback(id => {
      bindingRef.current?.select?.(id)
    }, [])
    return { items, canResolve, selectItem }
  }

  function derivePartnerAncestry(list, id) {
    const chain = []
    const seen = new Set()
    let cursor = id
    const byId = list?.byId
    while (cursor !== undefined && byId) {
      if (seen.has(cursor)) break
      seen.add(cursor)
      const summary = byId[cursor]
      if (!summary) break
      chain.unshift({
        id: summary.id,
        displayTitle: summary.displayTitle || summary.title || summary.id,
        subagent: summary.origin === 'subagent',
      })
      if (summary.origin !== 'subagent' && summary.origin !== 'side') break
      cursor = summary.parentId
    }
    return chain
  }

  function equalPartnerAncestry(left, right) {
    return left.length === right.length && left.every((item, index) => {
      const other = right[index]
      return other !== undefined && item.id === other.id && item.displayTitle === other.displayTitle
    })
  }

  /** Liquid Glass floating dual-island header rendered only for active partner conversations. */
  function PartnerLiquidGlassHeader({
    bot,
    sessionId,
    useSessions,
    useSessionStatus,
    useConversationViews,
    useStore,
    renderSlot,
    renderFactorySlot,
    open,
    useContextMenu,
    selectView,
    setPinned,
    t,
    useEntryPins,
    useEntryActions,
    hasSceneHint = false,
  }) {
    const layout = partnerTopbarLayout
    const { getTriggerProps } = useContextMenu?.() ?? {}
    const tabs = useConversationViews?.(value => value) ?? []
    const selectedId = useStore?.(state => state?.view) ?? null
    const unpinned = useEntryPins?.(ids => ids) ?? []
    const hasEntryActions = useEntryActions?.(registered => registered) ?? false
    const ancestry = useSessions?.(state => derivePartnerAncestry(state, sessionId), equalPartnerAncestry) ?? []
    const sessionCatalogTitle = useSessions
      ? useSessions(state => {
        const row = sessionId ? state?.byId?.[sessionId] : undefined
        return row?.displayTitle || row?.title || ''
      })
      : (() => {
        const row = sessionId ? avatarContext?.sessions?.list?.getSnapshot?.()?.byId?.[sessionId] : undefined
        return row?.displayTitle || row?.title || ''
      })()
    const sessionStatus = useSessionStatus?.(snapshot => (sessionId ? snapshot?.get?.(sessionId) : undefined))

    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const partnerVisualState = typeof useBotAvatarStatus === 'function' ? useBotAvatarStatus(bot, Boolean(bot && isPartnerMain)) : 'idle'

    // Observe ONLY the full outer row width, never a self-shrinking child container.
    // Only commit state when crossing a widthTier boundary to avoid per-pixel re-renders during drag/resize.
    const useTopbarLayoutEffect = typeof document !== 'undefined'
      ? (typeof useLayoutEffect === 'function'
        ? useLayoutEffect
        : (typeof React === 'object' && typeof React?.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect))
      : useEffect
    const rowRef = useRef(null)
    const toolsRef = useRef(null)
    const segRef = useRef(null)
    const tierRef = useRef('full')
    const [tier, setTier] = useState('full')
    const [moreOpen, setMoreOpen] = useState(false)
    const [overflowOpen, setOverflowOpen] = useState(false)

    useEffect(() => {
      const row = rowRef.current
      if (!row || typeof ResizeObserver === 'undefined') return
      const start = typeof React.startTransition === 'function' ? React.startTransition : fn => fn()
      const observer = new ResizeObserver(entries => {
        let nextTier = null
        for (const entry of entries) {
          const box = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize
          const next = Math.round(box?.inlineSize ?? entry.contentRect?.width ?? 0)
          if (next > 0) nextTier = layout ? layout.widthTier(next) : 'full'
        }
        if (nextTier !== null && nextTier !== tierRef.current) {
          tierRef.current = nextTier
          start(() => {
            setTier(prev => (prev === nextTier ? prev : nextTier))
          })
        }
      })
      observer.observe(row, { box: 'border-box' })
      return () => observer.disconnect()
    }, [layout])

    useTopbarLayoutEffect(() => {
      const row = rowRef.current
      const phase = row?.closest?.('[data-phase]')
      if (row && layout && typeof row.getBoundingClientRect === 'function') {
        const w = Math.round(row.getBoundingClientRect().width)
        if (w > 0) {
          const initialTier = layout.widthTier(w)
          if (initialTier !== tierRef.current) {
            tierRef.current = initialTier
            setTier(prev => (prev === initialTier ? prev : initialTier))
          }
        }
      }
      if (!phase) return
      phase.setAttribute('data-kode-topbar', 'partner')
      return () => phase.removeAttribute('data-kode-topbar')
    }, [layout])

    const fold = layout ? layout.foldMode(tier) : { foldActions: false, foldUtilities: false, compactParent: false, maxSegTabs: 2 }
    const hasFoldedTools = Boolean(fold.foldActions || fold.foldUtilities)

    const viewModel = useMemo(() => (layout
      ? layout.partitionViews({
        tabs,
        selectedId,
        unpinned,
        hasEntryActions,
        maxSegTabs: fold.maxSegTabs,
      })
      : {
        active: tabs[0],
        settingsTab: tabs.find(item => item?.id === 'kode-bot-settings') ?? null,
        isSettingsActive: selectedId === 'kode-bot-settings',
        visibleTabs: tabs.filter(item => item?.id === 'chat' || item?.id === 'kode-bot-settings'),
        moreTabs: tabs.filter(item => item?.id && item.id !== 'chat' && item.id !== 'kode-bot-settings'),
        moreEntries: tabs
          .filter(item => item?.id && item.id !== 'chat' && item.id !== 'kode-bot-settings')
          .map(tab => ({ id: tab.id, label: tab.label, pinned: false, active: tab.id === selectedId })),
        currentInMore: Boolean(selectedId && selectedId !== 'chat' && selectedId !== 'kode-bot-settings'),
        hasMoreMenu: Boolean(hasEntryActions || tabs.some(item => item?.id && item.id !== 'chat' && item.id !== 'kode-bot-settings')),
        showMoreOrb: false,
      }), [layout, tabs, selectedId, unpinned, hasEntryActions, fold.maxSegTabs])

    const { items: sessionMenuItems, canResolve: canResolveSessionMenu, selectItem: selectSessionMenuItem } = usePartnerSessionHeaderMenu(sessionId, moreOpen)

    useEffect(() => {
      setOverflowOpen(false)
      setMoreOpen(false)
    }, [sessionId])

    useEffect(() => {
      if (!hasFoldedTools && overflowOpen) setOverflowOpen(false)
    }, [hasFoldedTools, overflowOpen])

    useEffect(() => {
      if (!overflowOpen) return
      const onPointerDown = event => {
        const host = toolsRef.current
        if (!host) return
        if (host.contains(event.target)) return
        // Keep the overflow tray open when interacting with a portaled DSH menu/dialog spawned from its controls.
        if (event.target?.closest?.('[data-document-portal], [role="menu"], [role="dialog"], [role="listbox"]')) return
        setOverflowOpen(false)
      }
      const onKeyDown = event => {
        if (event.key === 'Escape') setOverflowOpen(false)
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [overflowOpen])

    const partnerName = bot?.name && bot.name.trim() ? bot.name.trim() : ''
    const fallbackTitle = (isPartnerMain && partnerName) || sessionCatalogTitle || partnerName || sessionId || ''
    const statusBadge = layout
      ? layout.resolveStatusBadge({ isPartnerMain, sessionStatus, partnerVisualState })
      : null

    const closeMore = useCallback(() => { setMoreOpen(false) }, [])
    const toggleMore = useCallback(() => {
      setOverflowOpen(false)
      setMoreOpen(value => !value)
    }, [])
    const handleSelectView = useCallback(viewId => {
      setMoreOpen(false)
      setOverflowOpen(false)
      const commit = () => { selectView?.(viewId) }
      if (typeof React.startTransition === 'function') React.startTransition(commit)
      else commit()
    }, [selectView])

    const handleSegKeyDown = useCallback(event => {
      const list = viewModel.visibleTabs
      if (!list || list.length < 2) return
      const currentIdx = list.findIndex(tab => tab.id === event.target?.getAttribute?.('data-view-id'))
      if (currentIdx < 0) return
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % list.length
      else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + list.length) % list.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = list.length - 1
      if (nextIdx < 0 || nextIdx === currentIdx) return
      event.preventDefault()
      const nextTab = list[nextIdx]
      handleSelectView(nextTab.id)
      const btn = segRef.current?.querySelector?.(`[data-view-id="${nextTab.id}"]`)
      btn?.focus?.()
    }, [viewModel.visibleTabs, handleSelectView])

    const avatarSize = 24
    const avatarNode = bot
      ? h('span', { className: 'kode-pg-avatar', title: fallbackTitle || undefined, 'aria-hidden': true },
        h(BotAvatar, { bot, size: avatarSize, showStatus: false }))
      : null

    // Render the real DSH `conversation.session.header.lineage` slot with native ancestry
    // and per-segment context-menu triggers (never binding current-session trigger onto nav).
    const renderCrumbSegment = (summary, index, list) => {
      const last = index === list.length - 1
      const label = (last && isPartnerMain && partnerName) ? partnerName : summary.displayTitle
      const titleNode = last
        ? h('span', { className: 'kode-pg-name', title: label }, label)
        : h('button', {
          type: 'button',
          className: 'kode-pg-crumb',
          title: label,
          onClick: () => { open?.(summary.id) },
        }, label)
      const lineage = last || summary.subagent
      const lineageOwner = {
        lineageSessionId: summary.id,
        displayTitle: summary.displayTitle,
        ...(last ? {} : { openTitle: () => { open?.(summary.id) } }),
      }
      const triggerProps = typeof getTriggerProps === 'function'
        ? getTriggerProps({ kind: 'session', value: { sessionId: summary.id, displayTitle: summary.displayTitle } })
        : null
      return h('span', {
        key: summary.id,
        className: `kode-pg-crumb-seg${last ? ' is-current' : ' is-ancestor'}`,
        ...(triggerProps ?? null),
      },
        index > 0 && h('span', { className: 'kode-pg-crumb-sep', 'aria-hidden': true }, '/'),
        lineage
          ? (summary.subagent
            ? renderSlot('conversation.session.header.lineage', lineageOwner, { fallback: titleNode })
            : h(React.Fragment, null,
              titleNode,
              renderSlot('conversation.session.header.lineage', lineageOwner, { fallback: null })))
          : titleNode)
    }

    const effectiveAncestry = ancestry.length > 0
      ? ancestry
      : (sessionId ? [{ id: sessionId, displayTitle: fallbackTitle, subagent: false }] : [])

    const identityNode = h('nav', {
      className: `kode-pg-identity${isPartnerMain ? '' : ' kode-pg-is-child'}`,
      'aria-label': t?.('session.hierarchy') || fallbackTitle,
    }, effectiveAncestry.map((summary, index) => renderCrumbSegment(summary, index, effectiveAncestry)))

    const statusBadgeNode = statusBadge
      ? h('span', {
        className: 'kode-pg-status',
        'data-tone': statusBadge.state,
        'data-contrast-check': statusBadge.state === 'awaiting' ? '' : undefined,
      }, kodeT(statusBadge.labelKey))
      : null

    const segmentedNode = viewModel.visibleTabs.length > 0
      ? h('div', {
        ref: segRef,
        className: 'kode-pg-seg',
        role: 'tablist',
        'aria-label': kodeT('视图切换'),
        'data-conversation-tabs': '',
        onKeyDown: handleSegKeyDown,
      }, viewModel.visibleTabs.map((viewTab, index) => {
        const isActive = viewTab.id === viewModel.active?.id
        const tabIndex = isActive || (viewModel.currentInMore && index === 0) ? 0 : -1
        return h('button', {
          key: viewTab.id,
          type: 'button',
          role: 'tab',
          tabIndex,
          'aria-selected': isActive,
          'aria-label': viewTab.label,
          title: viewTab.label,
          'data-view-id': viewTab.id,
          className: `kode-pg-seg-btn${isActive ? ' is-active' : ''}`,
          onClick: () => { handleSelectView(viewTab.id) },
        }, viewTab.label)
      }))
      : null

    const moreLabel = t?.('header.more') || t?.('session.moreViews') || kodeT('更多视图与插件')
    const overflowLabel = kodeT('更多工具')

    const toolsTrayMode = fold.foldActions && fold.foldUtilities
      ? 'all'
      : (fold.foldUtilities ? 'utilities' : 'none')

    const resolvedSessionRows = partnerTopbarLayout?.renderResolvedSessionMenuItems
      ? partnerTopbarLayout.renderResolvedSessionMenuItems(sessionMenuItems, {
        h,
        MenuItemButton,
        isValidElement: React?.isValidElement,
        renderSlot,
        slots: avatarContext?.slots,
        onSelect: selectSessionMenuItem,
        onDismiss: closeMore,
      })
      : []
    const showUnifiedMenu = Boolean(viewModel.hasMoreMenu || canResolveSessionMenu)

    const unifiedMoreMenu = showUnifiedMenu
      ? h(Menu, {
        open: moreOpen,
        onClose: closeMore,
        portal: true,
        autoFocus: true,
        align: 'end',
        className: 'kode-pg-more-anchor',
        listClassName: 'kode-pg-more-menu',
        anchor: h(Tooltip, { label: moreLabel, side: 'bottom', portal: true },
          h('button', {
            type: 'button',
            className: `kode-pg-glass-btn kode-pg-more-btn${(moreOpen || viewModel.currentInMore) ? ' is-active' : ''}`,
            'data-slot-id': 'entry-customization',
            'data-kode-pg-more': '',
            'aria-label': moreLabel,
            'aria-haspopup': 'menu',
            'aria-expanded': moreOpen,
            onClick: toggleMore,
          },
            PARTNER_TOPBAR_OVERFLOW_ICON,
            viewModel.currentInMore && h('span', { className: 'kode-pg-more-dot', 'aria-hidden': true }))),
      },
        viewModel.hasMoreMenu && h('div', { className: 'kode-pg-menu-section', 'data-menu-section': 'views' },
          h('div', { className: 'kode-pg-menu-heading', role: 'presentation' }, kodeT('更多视图与插件')),
          hasEntryActions
            ? renderSlot('conversation.session.header.views.actions', {
              entries: viewModel.moreEntries,
              onOpen: handleSelectView,
              onPinnedChange: setPinned,
              onDismiss: closeMore,
            })
            : viewModel.moreEntries.map(entry => h(MenuItemButton, {
              key: entry.id,
              current: entry.active,
              onSelect: () => { handleSelectView(entry.id) },
            }, entry.label))),
        viewModel.hasMoreMenu && resolvedSessionRows.length > 0 && h('div', { className: 'kode-pg-menu-sep', role: 'separator' }),
        resolvedSessionRows.length > 0 && h('div', { className: 'kode-pg-menu-section', 'data-menu-section': 'session' },
          ...resolvedSessionRows))
      : null

    const toolsIsland = h('div', {
      ref: toolsRef,
      className: 'kode-pg-island kode-pg-tools',
      'data-window-drag-exclude': '',
      'data-fold-mode': toolsTrayMode,
      'data-overflow-open': overflowOpen ? 'true' : 'false',
    },
      h('div', {
        className: 'kode-pg-tools-tray',
        'data-tray-mode': toolsTrayMode,
        'data-tray-open': (toolsTrayMode === 'all' && overflowOpen) ? 'true' : 'false',
        role: (toolsTrayMode === 'all' && overflowOpen) ? 'toolbar' : undefined,
        'aria-label': (toolsTrayMode === 'all' && overflowOpen) ? overflowLabel : undefined,
      },
        h('span', { className: 'kode-pg-slot kode-pg-slot-actions' },
          renderSlot('conversation.session.header.actions', {})),
        h('span', {
          className: 'kode-pg-utilities-group',
          'data-utilities-folded': toolsTrayMode === 'utilities' ? 'true' : 'false',
          'data-utilities-open': (toolsTrayMode === 'utilities' && overflowOpen) ? 'true' : 'false',
          role: (toolsTrayMode === 'utilities' && overflowOpen) ? 'toolbar' : undefined,
          'aria-label': (toolsTrayMode === 'utilities' && overflowOpen) ? overflowLabel : undefined,
        },
          h('span', { className: 'kode-pg-slot kode-pg-slot-utilities' },
            renderSlot('conversation.session.header.utilities', {})),
          !canResolveSessionMenu && typeof renderFactorySlot === 'function' && h('span', { className: 'kode-pg-slot kode-pg-slot-menu' },
            renderFactorySlot('contextMenu.button', {
              target: { kind: 'sessionHeader', value: { sessionId } },
              label: t?.('header.more') || overflowLabel,
              size: 'sm',
            })),
          h('span', { className: 'kode-pg-slot kode-pg-slot-corner', 'data-conversation-header-corner': '' },
            renderSlot('conversation.session.header.corner', {})))),
      hasFoldedTools && h(Tooltip, { label: overflowLabel, side: 'bottom', portal: true },
        h('button', {
          type: 'button',
          className: `kode-pg-glass-btn kode-pg-overflow-btn${overflowOpen ? ' is-active' : ''}`,
          'aria-label': overflowLabel,
          'aria-haspopup': 'true',
          'aria-expanded': overflowOpen,
          'data-kode-pg-overflow': '',
          onClick: () => {
            setMoreOpen(false)
            setOverflowOpen(value => !value)
          },
        }, PARTNER_TOPBAR_TOOLS_ICON)),
      unifiedMoreMenu)

    return h('div', {
      ref: rowRef,
      className: 'kode-pg-bar',
      'data-kode-partner-topbar': '',
      'data-kode-scene-hint': hasSceneHint ? '' : undefined,
      'data-width-tier': tier,
      'data-partner-session': isPartnerMain ? 'main' : 'child',
      'data-settings-active': viewModel.isSettingsActive ? 'true' : 'false',
    },
      h('div', { className: 'kode-pg-island kode-pg-left', 'data-window-drag-exclude': '' },
        avatarNode,
        identityNode,
        statusBadgeNode,
        segmentedNode),
      h('div', { className: 'kode-pg-drag-spacer', 'data-window-drag': '', 'aria-hidden': true }),
      h('div', { className: 'kode-pg-right-wrap' },
        toolsIsland))
  }
