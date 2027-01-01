/**
 * Pure claim and deferred-hide coordination for ExtensionViewPort instances.
 *
 * Every mounted port drives a native webview identified by `(extension, view)`.
 * Only the most recent claimant for that view identity may hide it, and releases
 * defer by one microtask so a sibling port mounting for the same view in the
 * same flush (tab switches, viewHome -> tab transitions, or reactive re-entry)
 * claims ownership before any `hideViews` IPC is sent, while switching to a
 * different view/panel of the same extension still hides the old native view.
 */

export type ShowSignature = {
  extension: string
  view: string
  fragment: string | null
  attempt: number
}

export type PortPhase = 'starting' | 'ready' | 'error'

export type PortRect = {
  x: number
  y: number
  width: number
  height: number
}

export function samePortRect(a: PortRect | null, b: PortRect): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function viewClaimKey(extension: string, view: string): string {
  return JSON.stringify([extension, view])
}

export function sameShowSignature(a: ShowSignature | null, b: ShowSignature): boolean {
  return (
    a !== null &&
    a.extension === b.extension &&
    a.view === b.view &&
    a.fragment === b.fragment &&
    a.attempt === b.attempt
  )
}

/**
 * Once a one-shot `sessionRef` has been delivered (`phase === 'ready'`, no
 * `showView` in flight, and `applied === activeShow.fragment`), the owner
 * clears `sessionRef` back to `undefined` (`next.fragment === null`) so later
 * remounts, overlay hides or native DSH session switches never replay a stale
 * `#kode-open-session=...`. Absorbing that `string -> null` settle updates the
 * port's active signature without issuing a redundant `showView` IPC.
 *
 * When a `show(A)` is still in flight (`showInFlight === true` or `applied`
 * has not yet recorded `activeShow.fragment`), clearing to `null` must NOT be
 * absorbed: the port must run `show({ fragment: null })` to advance `claim`
 * and supersede the in-flight `show(A)`.
 */
export function canAbsorbClearedFragment(
  activeShow: ShowSignature | null,
  next: ShowSignature,
  phase: PortPhase,
  state: { showInFlight: boolean; applied: string | null },
): boolean {
  return (
    !state.showInFlight &&
    phase === 'ready' &&
    activeShow !== null &&
    activeShow.extension === next.extension &&
    activeShow.view === next.view &&
    activeShow.attempt === next.attempt &&
    activeShow.fragment !== null &&
    state.applied === activeShow.fragment &&
    next.fragment === null
  )
}

export interface ExtensionPortDriverDeps {
  claims: ViewClaimCoordinator
  rect: () => PortRect | null
  showView: (extension: string, view: string, rect: PortRect, fragment: string | null) => Promise<void>
  hideViews: (extension: string, view: string) => Promise<void>
  onPhase: (phase: PortPhase, error: string) => void
  onSessionRefApplied?: (sessionRef: string) => void
  onSync?: () => void
  onShowStart?: (info: { extension: string; view: string; attempt: number; session: string | null }) => void
  onShowReady?: (info: { extension: string; view: string; elapsedMs: number }) => void
  onShowError?: (info: { extension: string; view: string; elapsedMs: number; error: unknown }) => void
  onSyncError?: (info: { extension: string; error: unknown }) => void
}

/**
 * Stateful show/hide/claim driver for a single `ExtensionViewPort` instance.
 * Coordinates claim generation, in-flight `showView` superseding, and one-shot
 * `sessionRef` fragment delivery/consumption.
 */
export class ExtensionPortDriver {
  private readonly deps: ExtensionPortDriverDeps
  private claim = 0
  private inFlightClaim = 0
  private claimedTarget: { extension: string; view: string; key: string } | null = null
  private activeShow: ShowSignature | null = null
  private applied: string | null = null
  private lastRect: PortRect | null = null

  constructor(deps: ExtensionPortDriverDeps) {
    this.deps = deps
  }

  get showInFlight(): boolean {
    return this.inFlightClaim !== 0 && this.inFlightClaim === this.claim
  }

  get appliedFragment(): string | null {
    return this.applied
  }

  reconcile(input: {
    extension: string
    view: string
    sessionRef: string | undefined
    attempt: number
    shouldShow: boolean
    phase: PortPhase
  }): Promise<void> | undefined {
    const nextFragment = input.sessionRef
      ? `kode-open-session=${encodeURIComponent(input.sessionRef)}`
      : null
    if (!input.shouldShow) {
      if (nextFragment === null) this.applied = null
      this.hide()
      return
    }
    // A failure waits for Retry instead of looping.
    if (input.phase === 'error') {
      if (nextFragment === null) this.applied = null
      return
    }
    const signature: ShowSignature = {
      extension: input.extension,
      view: input.view,
      fragment: nextFragment,
      attempt: input.attempt,
    }
    const targetKey = viewClaimKey(input.extension, input.view)
    if (this.claimedTarget?.key === targetKey && this.deps.claims.isLatest(targetKey, this.claim)) {
      if (sameShowSignature(this.activeShow, signature)) {
        if (input.phase === 'ready') this.deps.onSync?.()
        return
      }
      if (
        canAbsorbClearedFragment(this.activeShow, signature, input.phase, {
          showInFlight: this.showInFlight,
          applied: this.applied,
        })
      ) {
        this.activeShow = signature
        this.applied = null
        this.deps.onSync?.()
        return
      }
    }
    if (nextFragment === null) this.applied = null
    return this.show(signature, input.sessionRef ?? null)
  }

  async show(signature: ShowSignature, session: string | null): Promise<void> {
    const box = this.deps.rect()
    if (!box) return
    const targetKey = viewClaimKey(signature.extension, signature.view)
    if (this.claimedTarget && this.claimedTarget.key !== targetKey) this.hide()
    this.claim = this.deps.claims.acquire(targetKey)
    this.claimedTarget = { extension: signature.extension, view: signature.view, key: targetKey }
    this.activeShow = signature
    const mine = this.claim
    this.inFlightClaim = mine
    const next = signature.fragment
    const fragmentToSend = next === this.applied ? null : next
    const started = Date.now()
    const { extension, view } = signature
    this.deps.onShowStart?.({ extension, view, attempt: signature.attempt, session })
    try {
      await this.deps.showView(extension, view, box, fragmentToSend)
      if (this.inFlightClaim === mine) this.inFlightClaim = 0
      if (mine !== this.claim || this.claimedTarget?.key !== targetKey) {
        this.settleLate(extension, view, mine)
        return
      }
      this.lastRect = box
      this.applied = next
      this.deps.onPhase('ready', '')
      if (session && next) this.deps.onSessionRefApplied?.(session)
      this.deps.onShowReady?.({ extension, view, elapsedMs: Date.now() - started })
      this.deps.onSync?.()
    } catch (e) {
      if (this.inFlightClaim === mine) this.inFlightClaim = 0
      if (mine !== this.claim || this.claimedTarget?.key !== targetKey) return
      this.activeShow = null
      this.deps.onPhase('error', e instanceof Error ? e.message : String(e))
      this.deps.onShowError?.({ extension, view, elapsedMs: Date.now() - started, error: e })
    } finally {
      if (this.inFlightClaim === mine) this.inFlightClaim = 0
    }
  }

  hide(): void {
    const mine = this.claim
    const target = this.claimedTarget
    this.claim = 0
    this.inFlightClaim = 0
    this.claimedTarget = null
    this.activeShow = null
    this.lastRect = null
    if (!mine || !target) return
    this.deps.claims.release(target.key, mine, () => {
      void this.deps.hideViews(target.extension, target.view).catch(() => {})
    })
  }

  /**
   * A show that lands after this port let go of the view (left the mode,
   * switched tabs) would leave it on screen over Kode; hide it again unless
   * another port has claimed this view identity since.
   */
  private settleLate(extension: string, view: string, mine: number): void {
    const targetKey = viewClaimKey(extension, view)
    this.deps.claims.settleLate(targetKey, mine, () => {
      void this.deps.hideViews(extension, view).catch(() => {})
    })
  }

  syncLayout(phase: PortPhase): void {
    if (
      !this.claim ||
      !this.claimedTarget ||
      !this.deps.claims.isLatest(this.claimedTarget.key, this.claim) ||
      phase !== 'ready'
    ) {
      return
    }
    const box = this.deps.rect()
    if (!box || samePortRect(this.lastRect, box)) return
    this.lastRect = box
    const mine = this.claim
    const { extension, view, key: targetKey } = this.claimedTarget
    void this.deps
      .showView(extension, view, box, null)
      .then(() => {
        if (mine !== this.claim || this.claimedTarget?.key !== targetKey) {
          this.settleLate(extension, view, mine)
        }
      })
      .catch((e) => {
        this.lastRect = null
        this.deps.onSyncError?.({ extension, error: e })
      })
  }

  resetForRetry(): void {
    this.applied = null
    this.inFlightClaim = 0
  }
}

export interface ViewSessionTabLike {
  id: number
  sharedRuntime?: boolean
  dshSessionId?: string | null
  sessionId?: string | null
  nativeThreadId?: string | null
  backendKey?: string
  endpointId?: { kind: string } | null
}

export interface ViewSessionRequest {
  dshSessionId: string | null
  tabId: number
  nativeSessionId: string | null
  backendKey: string | null
}

function sameViewBackend(source: string | null, candidate: string | undefined): boolean {
  if (!source || !candidate) return true
  if (source === candidate) return true
  return candidate === `builtin-${source}` || source === `builtin-${candidate}`
}

/**
 * Record an explicit user intent to open a specific conversation in the
 * structured view (clicking a session/bot/notification, or switching TUI -> View
 * from an active conversation). Implicit fallback selections such as
 * `syncSharedSessions` -> `coldFallbackTab(tabs)` never create a request.
 */
export function createViewSessionRequest(
  tab: ViewSessionTabLike | null | undefined,
): ViewSessionRequest | null {
  if (!tab) return null
  if (tab.sharedRuntime) {
    const dsh = tab.dshSessionId?.trim() || null
    if (!dsh) return null
    const sid = tab.sessionId?.trim() || null
    const native = tab.nativeThreadId?.trim() || (sid && sid !== dsh ? sid : null)
    return {
      dshSessionId: dsh,
      tabId: tab.id,
      nativeSessionId: native,
      backendKey: tab.backendKey ?? null,
    }
  }
  if (tab.endpointId?.kind === 'remote') return null
  const dsh = tab.dshSessionId?.trim() || null
  const native = tab.sessionId?.trim() || null
  if (!dsh && !native) return null
  return {
    dshSessionId: dsh,
    tabId: tab.id,
    nativeSessionId: native,
    backendKey: tab.backendKey ?? null,
  }
}

export function tabMatchesViewSessionRequest(
  tab: ViewSessionTabLike | null | undefined,
  request: ViewSessionRequest,
): tab is ViewSessionTabLike & { sharedRuntime: true; dshSessionId: string } {
  if (!tab?.sharedRuntime) return false
  const dsh = tab.dshSessionId?.trim()
  if (!dsh) return false
  if (tab.id === request.tabId) return true
  if (request.dshSessionId && dsh === request.dshSessionId) return true
  if (request.nativeSessionId && sameViewBackend(request.backendKey, tab.backendKey)) {
    const native = tab.nativeThreadId?.trim()
    const sid = tab.sessionId?.trim()
    if (native === request.nativeSessionId || sid === request.nativeSessionId) return true
  }
  return false
}

/**
 * Compute the `sessionRef` prop passed to `ExtensionViewPort`.
 * Returns `undefined` when no explicit open request is pending (e.g. cold boot
 * where `syncSharedSessions` auto-selected `tabs[0]`), letting DSH restore its
 * own `dsh.sessions.current`.
 */
export function resolveViewSessionRef(
  request: ViewSessionRequest | null,
  activeTab: ViewSessionTabLike | null | undefined,
  tabs: readonly ViewSessionTabLike[] = [],
): string | undefined {
  if (!request) return undefined
  if (tabMatchesViewSessionRequest(activeTab, request)) {
    return activeTab.dshSessionId.trim()
  }
  if (request.dshSessionId || activeTab?.id === request.tabId) {
    const matched = tabs.find((tab) => tabMatchesViewSessionRequest(tab, request))
    if (matched) return matched.dshSessionId.trim()
  }
  return undefined
}

/**
 * Resolve the post-migration view request after an explicit TUI -> View switch.
 * Carries the pre-switch conversation's DSH session id if it moved/imported into
 * DSH, and drops to `null` if TUI had no active tab or the tab stayed in PTY /
 * failed migration (preventing `coldFallbackTab`'s `tabs[0]` from taking over).
 */
export function resolveSwitchedViewSessionRequest(
  sourceRequest: ViewSessionRequest | null,
  activeTab: ViewSessionTabLike | null | undefined,
  tabs: readonly ViewSessionTabLike[] = [],
): ViewSessionRequest | null {
  if (!sourceRequest) return null
  if (tabMatchesViewSessionRequest(activeTab, sourceRequest)) {
    return createViewSessionRequest(activeTab)
  }
  const matched =
    sourceRequest.dshSessionId || activeTab?.id === sourceRequest.tabId
      ? tabs.find((tab) => tabMatchesViewSessionRequest(tab, sourceRequest))
      : undefined
  return matched ? createViewSessionRequest(matched) : null
}

/**
 * Clear an explicit view request once `ExtensionViewPort` has delivered its
 * `sessionRef`, while preserving any newer request that superseded it in flight.
 */
export function consumeViewSessionRequest(
  request: ViewSessionRequest | null,
  appliedSessionRef: string,
  activeTab: ViewSessionTabLike | null | undefined,
  tabs: readonly ViewSessionTabLike[] = [],
): ViewSessionRequest | null {
  if (!request) return null
  return resolveViewSessionRef(request, activeTab, tabs) === appliedSessionRef ? null : request
}

type PendingHide = {
  claim: number
  cancelled: boolean
}

type ExtensionSlot = {
  latestClaim: number
  pendingHide: PendingHide | null
}

const defaultScheduleMicrotask = (fn: () => void) => {
  queueMicrotask(fn)
}

export class ViewClaimCoordinator {
  private readonly slots = new Map<string, ExtensionSlot>()
  private readonly scheduleMicrotask: (fn: () => void) => void

  constructor(scheduleMicrotask: (fn: () => void) => void = defaultScheduleMicrotask) {
    this.scheduleMicrotask = scheduleMicrotask
  }

  private slot(extension: string): ExtensionSlot {
    let entry = this.slots.get(extension)
    if (!entry) {
      entry = { latestClaim: 0, pendingHide: null }
      this.slots.set(extension, entry)
    }
    return entry
  }

  latestClaim(extension: string): number {
    return this.slots.get(extension)?.latestClaim ?? 0
  }

  isLatest(extension: string, claim: number): boolean {
    return claim > 0 && claim === this.latestClaim(extension)
  }

  /** Claim the native webview for `extension`, cancelling any pending deferred hide. */
  acquire(extension: string): number {
    const entry = this.slot(extension)
    if (entry.pendingHide) {
      entry.pendingHide.cancelled = true
      entry.pendingHide = null
    }
    entry.latestClaim += 1
    return entry.latestClaim
  }

  /**
   * Release a claim and invoke `onHide` only if this claim is still the latest
   * for `extension` after the current synchronous flush completes.
   */
  release(
    extension: string,
    claim: number,
    onHide: () => void,
    options: { immediate?: boolean } = {},
  ): boolean {
    const entry = this.slots.get(extension)
    if (!entry || claim <= 0 || claim !== entry.latestClaim) return false
    if (entry.pendingHide) {
      entry.pendingHide.cancelled = true
      entry.pendingHide = null
    }
    if (options.immediate) {
      onHide()
      return true
    }
    const token: PendingHide = { claim, cancelled: false }
    entry.pendingHide = token
    const schedule = this.scheduleMicrotask
    schedule(() => {
      if (entry.pendingHide === token) entry.pendingHide = null
      if (token.cancelled || token.claim !== entry.latestClaim) return
      onHide()
    })
    return true
  }

  /**
   * Settle a show that completed after its port released ownership.
   * Only hides if no newer port claimed the extension since.
   */
  settleLate(extension: string, mine: number, onHide: () => void): boolean {
    return this.release(extension, mine, onHide)
  }
}
