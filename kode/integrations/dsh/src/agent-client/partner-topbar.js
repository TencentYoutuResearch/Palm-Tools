  // Genre II · Liquid Glass floating dual-island topbar for partner conversations.
  const createPartnerTopbarLayout = /* @partnerTopbarLayout */ null
  const partnerTopbarLayout = typeof createPartnerTopbarLayout === 'function' ? createPartnerTopbarLayout() : null

  const PARTNER_TOPBAR_MORE_ICON = h('svg', {
    className: 'kode-pg-ic',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.45',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('rect', { x: '2.4', y: '2.4', width: '4.4', height: '4.4', rx: '1.2' }),
    h('rect', { x: '9.2', y: '2.4', width: '4.4', height: '4.4', rx: '1.2' }),
    h('rect', { x: '2.4', y: '9.2', width: '4.4', height: '4.4', rx: '1.2' }),
    h('path', { d: 'M11.4 9.5v3.8M9.5 11.4h3.8' }))

  const PARTNER_TOPBAR_OVERFLOW_ICON = h('svg', {
    className: 'kode-pg-ic',
    viewBox: '0 0 16 16',
    fill: 'currentColor',
    'aria-hidden': true,
  },
    h('circle', { cx: '3.6', cy: '8', r: '1.2' }),
    h('circle', { cx: '8', cy: '8', r: '1.2' }),
    h('circle', { cx: '12.4', cy: '8', r: '1.2' }))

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
  }) {
    const layout = partnerTopbarLayout
    const { getTriggerProps } = useContextMenu?.() ?? {}
    const tabs = useConversationViews?.(value => value) ?? []
    const selectedId = useStore?.(state => state?.view) ?? null
    const unpinned = useEntryPins?.(ids => ids) ?? []
    const hasEntryActions = useEntryActions?.(registered => registered) ?? false
    const ancestry = useSessions?.(state => derivePartnerAncestry(state, sessionId), equalPartnerAncestry) ?? []
    const catalogById = useSessions?.(state => state?.byId) ?? avatarContext?.sessions?.list?.getSnapshot?.()?.byId ?? {}
    const sessionStatus = useSessionStatus?.(snapshot => (sessionId ? snapshot?.get?.(sessionId) : undefined))

    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const partnerVisualState = typeof useBotAvatarStatus === 'function' ? useBotAvatarStatus(bot, Boolean(bot && isPartnerMain)) : 'idle'

    // Observe ONLY the full outer row width, never a self-shrinking child container.
    const rowRef = useRef(null)
    const toolsRef = useRef(null)
    const [rowWidth, setRowWidth] = useState(null)
    const [moreOpen, setMoreOpen] = useState(false)
    const [overflowOpen, setOverflowOpen] = useState(false)
    const lastNonSettingsViewRef = useRef(layout?.FIXED_VIEW_ID ?? 'chat')

    useEffect(() => {
      const row = rowRef.current
      if (!row || typeof ResizeObserver === 'undefined') return
      const start = typeof React.startTransition === 'function' ? React.startTransition : fn => fn()
      const observer = new ResizeObserver(entries => {
        start(() => {
          for (const entry of entries) {
            const box = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize
            const next = Math.round(box?.inlineSize ?? entry.contentRect?.width ?? 0)
            if (next > 0) setRowWidth(prev => (prev === next ? prev : next))
          }
        })
      })
      observer.observe(row, { box: 'border-box' })
      return () => observer.disconnect()
    }, [])

    const tier = layout ? layout.widthTier(rowWidth) : 'full'
    const fold = layout ? layout.foldMode(tier) : { foldActions: false, foldUtilities: false, compactParent: false, maxSegTabs: 4 }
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
        visibleTabs: tabs.filter(item => item?.id !== 'kode-bot-settings'),
        moreTabs: [],
        moreEntries: [],
        currentInMore: false,
        showMoreOrb: Boolean(hasEntryActions),
      }), [layout, tabs, selectedId, unpinned, hasEntryActions, fold.maxSegTabs])

    useEffect(() => {
      if (viewModel.active?.id && viewModel.active.id !== 'kode-bot-settings') {
        lastNonSettingsViewRef.current = viewModel.active.id
      }
    }, [viewModel.active?.id])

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

    const catalogRow = sessionId ? catalogById?.[sessionId] : undefined
    const partnerName = bot?.name && bot.name.trim() ? bot.name.trim() : ''
    const fallbackTitle = (isPartnerMain && partnerName) || catalogRow?.displayTitle || catalogRow?.title || partnerName || sessionId || ''
    const statusBadge = layout
      ? layout.resolveStatusBadge({ isPartnerMain, sessionStatus, partnerVisualState })
      : null

    const closeMore = useCallback(() => { setMoreOpen(false) }, [])
    const toggleMore = useCallback(() => {
      setOverflowOpen(false)
      setMoreOpen(value => !value)
    }, [])
    const toggleSettings = useCallback(() => {
      setOverflowOpen(false)
      setMoreOpen(false)
      if (viewModel.isSettingsActive) {
        selectView?.(lastNonSettingsViewRef.current || (layout?.FIXED_VIEW_ID ?? 'chat'))
      } else {
        selectView?.(layout?.SETTINGS_VIEW_ID ?? 'kode-bot-settings')
      }
    }, [viewModel.isSettingsActive, selectView, layout])

    const compactAvatar = tier !== 'full'
    const avatarSize = compactAvatar ? 20 : 24
    const avatarNode = bot
      ? h('span', { className: 'kode-pg-avatar', 'aria-hidden': true },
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
        className: 'kode-pg-seg',
        role: 'tablist',
        'aria-label': kodeT('视图切换'),
        'data-conversation-tabs': '',
      }, viewModel.visibleTabs.map(viewTab => {
        const isActive = !viewModel.isSettingsActive && viewTab.id === viewModel.active?.id
        return h('button', {
          key: viewTab.id,
          type: 'button',
          role: 'tab',
          'aria-selected': isActive,
          'data-view-id': viewTab.id,
          className: `kode-pg-seg-btn${isActive ? ' is-active' : ''}`,
          onClick: () => { selectView?.(viewTab.id) },
        }, viewTab.label)
      }))
      : null

    const settingsLabel = viewModel.isSettingsActive ? kodeT('返回对话') : kodeT('伙伴设置')
    const moreLabel = t?.('session.moreViews') || kodeT('更多视图与插件')
    const overflowLabel = kodeT('更多工具')

    const toolsTrayMode = fold.foldActions && fold.foldUtilities
      ? 'all'
      : (fold.foldUtilities ? 'utilities' : 'none')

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
          typeof renderFactorySlot === 'function' && h('span', { className: 'kode-pg-slot kode-pg-slot-menu' },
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
        }, PARTNER_TOPBAR_OVERFLOW_ICON)),
      h('span', { className: 'kode-pg-sep', 'aria-hidden': true }),
      viewModel.settingsTab && h(Tooltip, { label: settingsLabel, side: 'bottom', portal: true },
        h('button', {
          type: 'button',
          className: `kode-pg-glass-btn kode-pg-settings-btn${viewModel.isSettingsActive ? ' is-active' : ''}`,
          'data-slot-id': layout?.SETTINGS_VIEW_ID ?? 'kode-bot-settings',
          'aria-label': settingsLabel,
          'aria-pressed': viewModel.isSettingsActive,
          onClick: toggleSettings,
        }, h(IconSettingsOutlineRegular, { size: 15, 'aria-hidden': true }))))

    // Standalone persistent More (entry-customization) glass orb — NEVER hidden when overflow tabs === 0.
    const moreOrb = viewModel.showMoreOrb
      ? h('div', { className: 'kode-pg-island kode-pg-more-orb', 'data-window-drag-exclude': '' },
        h(Menu, {
          open: moreOpen,
          onClose: closeMore,
          portal: true,
          autoFocus: true,
          className: 'kode-pg-more-anchor',
          listClassName: 'kode-pg-more-menu',
          anchor: h(Tooltip, { label: moreLabel, side: 'bottom', portal: true },
            h('button', {
              type: 'button',
              className: `kode-pg-glass-btn kode-pg-more-btn${(moreOpen || viewModel.currentInMore) ? ' is-active' : ''}`,
              'data-slot-id': 'entry-customization',
              'aria-label': moreLabel,
              'aria-haspopup': 'menu',
              'aria-expanded': moreOpen,
              onClick: toggleMore,
            }, PARTNER_TOPBAR_MORE_ICON)),
        }, renderSlot('conversation.session.header.views.actions', {
          entries: viewModel.moreEntries,
          onOpen: selectView,
          onPinnedChange: setPinned,
          onDismiss: closeMore,
        })))
      : null

    return h('div', {
      ref: rowRef,
      className: 'kode-pg-bar',
      'data-kode-partner-topbar': '',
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
        toolsIsland,
        moreOrb))
  }
