/** One all-period scan at a time; freshness is scoped to the local calendar day. */
export function createModelUsageHistory<T>(
  fetch: () => Promise<T>,
  onLoad: (snapshot: T) => void,
  day = () => new Date().toDateString(),
) {
  let loadedDay: string | null = null
  let pending: Promise<T> | null = null
  return {
    needsRefresh: (force = false) => force || loadedDay !== day(),
    load(): Promise<T> {
      if (pending) return pending
      const requestedDay = day()
      pending = fetch().then((snapshot) => {
        onLoad(snapshot)
        loadedDay = requestedDay
        return snapshot
      }).finally(() => { pending = null })
      return pending
    },
  }
}
