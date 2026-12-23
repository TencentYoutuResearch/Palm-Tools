// Also inlined into DSH's classic-script client. Keep this function self-contained.
/** @typedef {'idle' | 'checking' | 'downloading' | 'installing' | 'installed'} DesktopUpdatePhase */

/** @param {any} [input] */
export function desktopUpdateState(input) {
  const source = input ?? {}
  const string = value => typeof value === 'string' ? value : ''
  const bytes = value => Number.isFinite(value) && value >= 0 ? value : null
  /** @type {DesktopUpdatePhase} */
  const phase = ['idle', 'checking', 'downloading', 'installing', 'installed'].includes(source.phase)
    ? source.phase : 'idle'
  const version = string(source.update?.version)
  const manualReason = string(source.update?.manualReason)
  const releaseNotes = string(source.update?.releaseNotes ?? source.update?.body).trim().slice(0, 8000).trimEnd()
  return {
    phase,
    update: version ? {
      version,
      manual: source.update.manual === true,
      ...(releaseNotes ? { releaseNotes } : {}),
      ...(manualReason ? { manualReason } : {}),
    } : null,
    currentVersion: string(source.currentVersion),
    pendingVersion: string(source.pendingVersion) || null,
    downloaded: bytes(source.downloaded) ?? 0,
    contentLength: bytes(source.contentLength) || null,
    error: string(source.error),
    beta: source.beta === true,
    unavailable: source.unavailable === true,
    checked: source.checked === true,
  }
}

/** @param {any} [payload] */
export function desktopUpdateProgress(payload) {
  const { downloaded, contentLength } = desktopUpdateState({
    downloaded: payload?.downloaded ?? payload?.transferred,
    contentLength: payload?.contentLength ?? payload?.total,
  })
  return { downloaded, contentLength }
}
