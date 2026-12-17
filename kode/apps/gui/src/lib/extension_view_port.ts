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
