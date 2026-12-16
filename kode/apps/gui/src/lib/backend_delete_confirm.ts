export type DeleteConfirmState = string | null

export type DeleteConfirmTransition =
  | { kind: 'arm'; next: string }
  | { kind: 'confirm'; key: string; next: null }

/**
 * Pure two-click inline delete confirmation state machine.
 *
 * - Clicking a target when nothing (or a different target) is armed switches to
 *   the armed state for that target without executing deletion.
 * - Clicking the already-armed target executes deletion and clears the state.
 */
export function advanceInlineDeleteConfirm(
  current: DeleteConfirmState,
  key: string,
): DeleteConfirmTransition {
  if (current === key) {
    return { kind: 'confirm', key, next: null }
  }
  return { kind: 'arm', next: key }
}

export function cancelInlineDeleteConfirm(): null {
  return null
}

/**
 * Drops a stale armed key after a backend list refresh if that entry no longer
 * exists.
 */
export function reconcileInlineDeleteConfirm(
  current: DeleteConfirmState,
  existingKeys: Iterable<string>,
): DeleteConfirmState {
  if (current === null) return null
  for (const key of existingKeys) {
    if (key === current) return current
  }
  return null
}
