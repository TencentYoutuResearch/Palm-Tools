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
      pinned: !unpinnedSet.has(tab.id) && visibleIds.has(tab.id),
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

  return {
    SETTINGS_VIEW_ID,
    FIXED_VIEW_ID,
    widthTier,
    foldMode,
    partitionViews,
    resolveStatusBadge,
  }
}

export const partnerTopbarLayout = createPartnerTopbarLayout()
