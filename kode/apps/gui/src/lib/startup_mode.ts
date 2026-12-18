/** The engine distinguishes a fresh profile from a pre-mode Kode installation. */
export type UiMode = 'tui' | 'view'
export type StartupMode = UiMode | 'legacy' | 'choose'

/** null opens the setup panel. An explicit state.json choice always wins. */
export function initialMode(stored: StartupMode, legacy: string | null): UiMode | null {
  if (stored === 'tui' || stored === 'view') return stored
  if (legacy === 'tui' || legacy === 'view') return legacy
  return stored === 'legacy' ? 'tui' : null
}

/** Required, mode-independent work only. Extension discovery reads the
 * registry without starting DSH. A failed step is retried in place. */
export const workspaceSteps = ['preferences', 'events', 'backends', 'extensions'] as const
type WorkspaceStep = typeof workspaceSteps[number]

export async function prepareWorkspace(
  steps: Record<WorkspaceStep, () => Promise<void>>,
  advance: (index: number) => void,
  waitForRetry: (step: WorkspaceStep, error: unknown) => Promise<void>,
): Promise<void> {
  for (const [index, step] of workspaceSteps.entries()) {
    advance(index)
    for (;;) {
      try {
        await steps[step]()
        break
      } catch (error) {
        await waitForRetry(step, error)
      }
    }
  }
}
