/**
 * Startup scheduling shared by the first owner view and the runtime bridge.
 *
 * A cold start has a long maintenance drain: every saved conversation that
 * has no up-to-date published projection is inspected and republished in
 * small batches. Running that drain while the owner view is still loading
 * saturates both this process and the workbench service, which delays the
 * first screen (and the view restore commands queued behind it). Defer the
 * drain for a short startup grace period, and again briefly after the first
 * view has been served, without ever postponing it indefinitely.
 *
 * Only the Kode host arms this policy; other dsh hosts and the unit tests
 * keep the regular publication cadence.
 */
let armed = false, started = 0, interactiveAt = 0
const STARTUP_GRACE_MS = 45_000
const AFTER_INTERACTIVE_MS = 10_000
const MODEL_CATALOG_GRACE_MS = 15_000
const MODEL_CATALOG_AFTER_INTERACTIVE_MS = 4_000

export function armStartupPriority() {
  if (armed) return
  armed = true
  started = Date.now()
}

export function markViewInteractive() {
  if (armed && !interactiveAt) interactiveAt = Date.now()
}

/**
 * `coldLimit` for a background publication pass. Zero still publishes the
 * live directory (which registers the runtime and settles commands), but
 * skips inspecting stored conversation histories.
 */
export function coldHistoryBudget(defaultBudget) {
  if (!armed) return defaultBudget
  const now = Date.now()
  if (!interactiveAt) return now - started < STARTUP_GRACE_MS ? 0 : defaultBudget
  return now - interactiveAt < AFTER_INTERACTIVE_MS ? 0 : defaultBudget
}

/** Earliest wall-clock timestamp when background cold history inspection is
 *  permitted by startup priority, or 0 when immediately permitted. */
export function coldHistoryNextBudgetAt() {
  if (!armed) return 0
  return interactiveAt ? interactiveAt + AFTER_INTERACTIVE_MS : started + STARTUP_GRACE_MS
}

/** Whether broad global model-catalog probes should avoid spawning cold native
 *  CLIs synchronously on the HTTP request path during startup hydration. */
export function isModelCatalogDeferred() {
  if (!armed) return false
  const now = Date.now()
  if (!interactiveAt) return now - started < MODEL_CATALOG_GRACE_MS
  return now - interactiveAt < MODEL_CATALOG_AFTER_INTERACTIVE_MS
}

/** Earliest wall-clock timestamp when deferred cold model-catalog probes may run. */
export function modelCatalogNextAt() {
  if (!armed) return 0
  return interactiveAt ? interactiveAt + MODEL_CATALOG_AFTER_INTERACTIVE_MS : started + MODEL_CATALOG_GRACE_MS
}
