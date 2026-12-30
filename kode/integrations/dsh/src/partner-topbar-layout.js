/** Pure layout, view-partition, and status helpers for the partner Liquid Glass topbar. */
export function createPartnerTopbarLayout() {
  const SETTINGS_VIEW_ID = 'kode-bot-settings'
  const FIXED_VIEW_ID = 'chat'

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
    return { foldActions: false, foldUtilities: false, compactParent: false, maxSegTabs: 4 }
  }

  /**
   * Partition registered conversation views between:
   * - the left glass island's segmented slider (`visibleTabs`, never includes `kode-bot-settings`)
   * - the right glass island's dedicated settings gear (`settingsTab`)
   * - the standalone persistent More (`entry-customization`) orb (`moreEntries`).
   *
   * `showMoreOrb` stays true whenever `hasEntryActions` is true — even when `moreEntries.length === 0`.
   */
  function partitionViews({ tabs = [], selectedId = null, unpinned = [], hasEntryActions = false, maxSegTabs = 4 } = {}) {
    const list = Array.isArray(tabs) ? tabs : []
    const unpinnedSet = new Set(Array.isArray(unpinned) ? unpinned : [])
    const active = (selectedId != null ? list.find(tab => tab?.id === selectedId) : undefined)
      ?? list.find(tab => tab?.id === FIXED_VIEW_ID)
      ?? list[0]
    const settingsTab = list.find(tab => tab?.id === SETTINGS_VIEW_ID) ?? null
    const isSettingsActive = active?.id === SETTINGS_VIEW_ID
    const segTabs = list.filter(tab => tab?.id && tab.id !== SETTINGS_VIEW_ID)
    const preferred = [
      ...segTabs.filter(tab => tab.id === FIXED_VIEW_ID),
      ...segTabs.filter(tab => tab.id !== FIXED_VIEW_ID && !unpinnedSet.has(tab.id)),
    ]
    const limit = Math.max(1, Number.isFinite(maxSegTabs) ? Math.floor(maxSegTabs) : 4)
    const visibleTabs = hasEntryActions ? preferred.slice(0, limit) : preferred
    const visibleIds = new Set(visibleTabs.map(tab => tab.id))
    const moreTabs = segTabs.filter(tab => !visibleIds.has(tab.id))
    const moreEntries = moreTabs.map(tab => ({
      id: tab.id,
      label: tab.label,
      pinned: !unpinnedSet.has(tab.id),
      active: tab.id === active?.id,
    }))
    const currentInMore = moreTabs.some(tab => tab.id === active?.id)
    const showMoreOrb = Boolean(hasEntryActions || moreEntries.length > 0)
    return {
      active,
      settingsTab,
      isSettingsActive,
      visibleTabs,
      moreTabs,
      moreEntries,
      currentInMore,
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
