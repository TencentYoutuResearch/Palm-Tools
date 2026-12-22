import { get } from 'svelte/store'
import { checkForUpdates, installAppUpdate, restartAfterUpdate, setBetaUpdates, updates } from './app_updates.ts'

const currentUpdateState = () => get(updates)

export function dshUpdateMessage({ update, phase, currentVersion, downloaded, contentLength, error, beta, unavailable, pendingVersion, checked }: ReturnType<typeof currentUpdateState>) {
  return {
    type: 'kode-app-update',
    update: update ? { version: update.version, manual: !!update.manual, ...(update.manualReason && { manualReason: update.manualReason }) } : null,
    phase, currentVersion, downloaded, contentLength, error, beta, unavailable, pendingVersion, checked,
  }
}

export function handleDshUpdateAction(
  event: { extension: string; view: string; action: string },
  post: (message: ReturnType<typeof dshUpdateMessage>) => void,
  reportError: (error: string) => void,
): boolean {
  if (event.extension !== 'kode.new-ui' || event.view !== 'dsh') return false
  const state = currentUpdateState()
  async function run(action: () => Promise<void>) {
    await action()
    const { error } = get(updates)
    if (error) reportError(error)
  }

  switch (event.action) {
    case 'app-update-state':
      post(dshUpdateMessage(state))
      return true
    case 'app-update-check':
      void checkForUpdates()
      return true
    case 'app-update-beta-on':
    case 'app-update-beta-off':
      setBetaUpdates(event.action === 'app-update-beta-on')
      return true
    case 'app-update-install':
      if (state.update && state.phase === 'idle') void run(installAppUpdate)
      return true
    case 'app-update-restart':
      if (state.phase === 'installed') void run(restartAfterUpdate)
      return true
    default:
      return false
  }
}
