/** Pure layout, view-partition, and status helpers for the partner Liquid Glass topbar (Plan A). */
export function createPartnerTopbarLayout() {
  const SETTINGS_VIEW_ID = 'kode-bot-settings'
  const FIXED_VIEW_ID = 'chat'
  const PRIMARY_VIEW_IDS = [FIXED_VIEW_ID, SETTINGS_VIEW_ID]

  /** Classify the outer header row's real available inline width into a responsive tier. */
  function widthTier(rowWidth) {
    if (typeof rowWidth !== 'number' || !Number.isFinite(rowWidth) || rowWidth <= 0) return 'full'
    if (rowWidth <= 400) return 'ultra'
    if (rowWidth <= 540) return 'narrow'
    if (rowWidth <= 720) return 'compact'
    return 'full'
  }

  /** Folding rules for each width tier. Secondary tools fold into the overflow button on narrow widths. */
  function foldMode(tier) {
    if (tier === 'ultra') {
      return { foldActions: true, foldUtilities: true, compactParent: true, maxSegTabs: 2 }
    }
    if (tier === 'narrow') {
      return { foldActions: true, foldUtilities: true, compactParent: false, maxSegTabs: 2 }
    }
    if (tier === 'compact') {
      return { foldActions: false, foldUtilities: true, compactParent: false, maxSegTabs: 2 }
    }
    return { foldActions: false, foldUtilities: false, compactParent: false, maxSegTabs: 2 }
  }

  /**
   * Plan A view partition (true 2-island topbar):
   * - Left glass island segmented switcher (`visibleTabs`): high-frequency primary views
   *   strictly ordered as 「对话 | 设置」 (`chat` / `kode-bot-settings`).
   * - Low-frequency views (`trajectory`) and any extension views are consolidated into
   *   `moreTabs` / `moreEntries` inside the right island's unified `⋯` menu.
   * - Standalone `⊞+` orb is eliminated (`showMoreOrb: false`); `hasMoreMenu` reports
   *   whether views or entry-customization actions should appear inside `⋯`.
   */
  function partitionViews({ tabs = [], selectedId = null, unpinned = [], hasEntryActions = false, maxSegTabs = 2 } = {}) {
    const list = Array.isArray(tabs) ? tabs : []
    const unpinnedSet = new Set(Array.isArray(unpinned) ? unpinned : [])
    const active = (selectedId != null ? list.find(tab => tab?.id === selectedId) : undefined)
      ?? list.find(tab => tab?.id === FIXED_VIEW_ID)
      ?? list[0]
    const settingsTab = list.find(tab => tab?.id === SETTINGS_VIEW_ID) ?? null
    const isSettingsActive = active?.id === SETTINGS_VIEW_ID
    const primaryTabs = PRIMARY_VIEW_IDS
      .map(id => list.find(tab => tab?.id === id))
      .filter(Boolean)
    const limit = Math.max(1, Number.isFinite(maxSegTabs) ? Math.floor(maxSegTabs) : 2)
    const visibleTabs = primaryTabs.slice(0, limit)
    const visibleIds = new Set(visibleTabs.map(tab => tab.id))
    const moreTabs = list.filter(tab => tab?.id && !visibleIds.has(tab.id))
    const moreEntries = moreTabs.map(tab => ({
      id: tab.id,
      label: tab.label,
      // Matches upstream ConversationViewActionEntry.pinned: false while manually unpinned;
      // a pinned view still enters More when excluded from the Plan A 2-tab primary switcher.
      pinned: !unpinnedSet.has(tab.id),
      active: tab.id === active?.id,
    }))
    const currentInMore = moreTabs.some(tab => tab.id === active?.id)
    const hasMoreMenu = Boolean(hasEntryActions || moreEntries.length > 0)
    const showMoreOrb = false
    return {
      active,
      settingsTab,
      isSettingsActive,
      visibleTabs,
      moreTabs,
      moreEntries,
      currentInMore,
      hasMoreMenu,
      showMoreOrb,
    }
  }

  /** Resolve the live partner topbar status pill (`待确认` / `运行中` / `委派中`), or null when idle. */
  function resolveStatusBadge({ isPartnerMain = false, sessionStatus = null, partnerVisualState = 'idle' } = {}) {
    if (sessionStatus?.pendingInteraction || (isPartnerMain && partnerVisualState === 'awaiting')) {
      return { state: 'awaiting', labelKey: '待确认' }
    }
    if (sessionStatus?.running || (isPartnerMain && partnerVisualState === 'running')) {
      return { state: 'running', labelKey: '运行中' }
    }
    if (isPartnerMain && partnerVisualState === 'delegating') {
      return { state: 'delegating', labelKey: '委派中' }
    }
    return null
  }

  /**
   * Safely resolve a `MenuActionView.icon` (`{ key, src? }` plain object) into a valid ReactNode
   * matching upstream `dsh-client-ui-context-menu/src/client/View.tsx`. Never returns a plain object.
   */
  function resolveContextMenuIcon(icon, { h, isValidElement, renderSlot, slots } = {}) {
    if (icon == null || typeof icon === 'boolean') return undefined
    if (typeof icon === 'string' || typeof icon === 'number') return icon
    if (typeof isValidElement === 'function' && isValidElement(icon)) return icon
    if (typeof icon === 'object' && typeof icon.key === 'string' && icon.key) {
      if (typeof renderSlot === 'function') {
        try {
          const rendered = renderSlot('contextMenu.icon', { icon }, { entryKey: icon.key })
          if (rendered != null && rendered !== false) return rendered
        } catch {
          // ConversationSessionHeader's renderSlot is scoped to conversation.session.header.*;
          // fall through to direct contextMenu.icon slot lookup below.
        }
      }
      const entries = slots?.entriesOfSlot?.('contextMenu.icon')
      if (Array.isArray(entries) && typeof h === 'function') {
        const match = entries.find(entry => entry?.options?.key === icon.key && typeof entry?.component === 'function')
        if (match) return h(match.component, { icon })
      }
      if (typeof icon.src === 'string' && icon.src && typeof h === 'function') {
        return h('img', { src: icon.src, alt: '', className: 'kode-pg-menu-icon-img', width: 14, height: 14, 'aria-hidden': true })
      }
      return undefined
    }
    return undefined
  }

  /**
   * Subscribe to `contextMenus.resolve({ kind: 'sessionHeader', value: { sessionId } })` and expose
   * `select(id)` + `dispose()` so clicking a rendered item invokes `resolution.select(id)` while live.
   */
  function bindSessionHeaderMenu(menus, sessionId, onItems) {
    if (typeof menus?.resolve !== 'function' || !sessionId) {
      onItems?.([])
      return { select() {}, dispose() {} }
    }
    let active = true
    let resolution = null
    let unsubscribe = null
    try {
      resolution = menus.resolve({ kind: 'sessionHeader', value: { sessionId } })
      const sync = () => {
        if (!active) return
        const next = resolution?.source?.getSnapshot?.()
        onItems?.(Array.isArray(next) ? next : [])
      }
      sync()
      unsubscribe = resolution?.source?.subscribe?.(sync)
      resolution?.ready?.then?.(sync, () => {})
    } catch {
      resolution = null
      onItems?.([])
    }
    return {
      select(id) {
        if (!active || id == null) return
        resolution?.select?.(id)
      },
      dispose() {
        if (!active) return
        active = false
        try { unsubscribe?.() } catch {}
        try { resolution?.dispose?.() } catch {}
        resolution = null
      },
    }
  }

  /**
   * Project resolved `MenuActionView[]` into `MenuItemButton` rows:
   * - Calls `onSelect(item.id)` BEFORE `onDismiss()` so `resolution.select(id)` executes before cleanup disposes it.
   * - Resolves `{ key, src? }` icons through `resolveContextMenuIcon` (never passing plain objects to React).
   * - Maps `separatorBefore`, `disabled`, `disabledReason`, `danger`, and nested `children` groups.
   */
  function renderResolvedSessionMenuItems(items, {
    h,
    MenuItemButton,
    isValidElement,
    renderSlot,
    slots,
    onSelect,
    onDismiss,
  } = {}, prefix = 'ctx') {
    if (!Array.isArray(items) || items.length === 0 || typeof h !== 'function' || !MenuItemButton) return []
    const out = []
    items.forEach((item, index) => {
      if (!item) return
      const key = `${prefix}:${item.id ?? index}`
      if (item.kind === 'separator' || item.type === 'separator') {
        out.push(h('div', { key, className: 'kode-pg-menu-sep', role: 'separator' }))
        return
      }
      const nested = Array.isArray(item.children) ? item.children : (Array.isArray(item.items) ? item.items : null)
      if (nested && nested.length > 0) {
        if (item.separatorBefore && out.length > 0) {
          out.push(h('div', { key: `${key}:sep`, className: 'kode-pg-menu-sep', role: 'separator' }))
        }
        if (item.label) out.push(h('div', { key: `${key}:h`, className: 'kode-pg-menu-heading', role: 'presentation' }, item.label))
        out.push(...renderResolvedSessionMenuItems(nested, {
          h, MenuItemButton, isValidElement, renderSlot, slots, onSelect, onDismiss,
        }, key))
        return
      }
      const label = item.label ?? item.title ?? item.id
      if (!label) return
      const fallbackInvoke = item.run ?? item.onSelect ?? item.action
      out.push(h(MenuItemButton, {
        key,
        disabled: Boolean(item.disabled),
        disabledReason: item.disabledReason,
        danger: Boolean(item.danger || item.tone === 'danger' || item.destructive),
        separatorBefore: Boolean(item.separatorBefore),
        icon: resolveContextMenuIcon(item.icon, { h, isValidElement, renderSlot, slots }),
        onSelect: () => {
          if (typeof onSelect === 'function' && item.id != null) {
            onSelect(item.id)
          } else if (typeof fallbackInvoke === 'function') {
            void Promise.resolve(fallbackInvoke())
          }
          onDismiss?.()
        },
      }, label))
    })
    return out
  }

  return {
    SETTINGS_VIEW_ID,
    FIXED_VIEW_ID,
    widthTier,
    foldMode,
    partitionViews,
    resolveStatusBadge,
    resolveContextMenuIcon,
    bindSessionHeaderMenu,
    renderResolvedSessionMenuItems,
  }
}

export const partnerTopbarLayout = createPartnerTopbarLayout()
