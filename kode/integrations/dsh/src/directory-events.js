import { setTimeout as delay } from 'node:timers/promises'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { invalidateSessionList } from './session-list-read.js'

export const BRIDGE_DIRECTORY_EVENTS = '/api/v1/messaging/workbench/directory-events'

export async function followDirectoryEvents(open, changed, signal, logger) {
  let retry = 1000
  while (!signal.aborted) {
    try {
      const body = await open(signal)
      for await (const frame of body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 256 * 1024 }))) {
        if (signal.aborted) return
        if (frame.event !== 'directory_changed') continue
        retry = 1000
        changed(frame.id === 'runtime')
      }
    } catch (error) {
      if ([401, 403, 404, 405].includes(error.status)) return
      if (!signal.aborted) logger?.debug?.('Kode directory feed disconnected: %s', error.message)
    }
    await delay(retry, undefined, { signal, ref: false }).catch(() => {})
    retry = Math.min(retry * 2, 30_000)
  }
}

export function registerDirectoryEvents(ctx, backend) {
  const stop = new AbortController()
  let metadataTimer, metadataReconcile = false
  let timer, revision = 0, reconcile = false, publishing = false, dirty = false
  const schedule = () => {
    if (stop.signal.aborted || timer || publishing) return
    timer = setTimeout(async () => {
      timer = undefined
      publishing = true
      dirty = false
      clearTimeout(metadataTimer)
      metadataTimer = undefined
      reconcile ||= metadataReconcile
      metadataReconcile = false
      const refresh = reconcile
      reconcile = false
      try {
        if (refresh) await ctx.get?.('workspaceRegistry')?.refreshCatalog?.()
      } catch (error) {
        ctx.logger?.warn?.('Kode workspace catalog refresh failed: %s', error.message)
      } finally {
        publishing = false
        if (!stop.signal.aborted) {
          invalidateSessionList(ctx.get?.('sessionController'))
          ctx.emit('kode/directory-changed', ++revision)
          if (dirty) schedule()
        }
      }
    }, 60)
    timer.unref?.()
  }
  const invalidate = (bridge = false) => {
    dirty = true
    reconcile ||= bridge
    schedule()
  }
  const invalidateMetadata = (bridge = false) => {
    metadataReconcile ||= bridge
    if (metadataTimer) return
    metadataTimer = setTimeout(() => {
      metadataTimer = undefined
      invalidate()
    }, 2000)
    metadataTimer.unref?.()
  }
  const disposers = [
    ctx.on('kode/directory-invalidated', () => invalidate(), { global: true }),
    ...['session/created', 'session/disposed', 'workspace/session-archived'].map(name =>
      ctx.on(name, () => invalidate(), { global: true })),
    ctx.on('session/event', (_session, event) => {
      if (['session/title', 'turn/start', 'turn/end', 'request/header'].includes(event.type)) invalidateMetadata()
    }, { global: true }),
  ]
  void followDirectoryEvents(signal => backend.stream(BRIDGE_DIRECTORY_EVENTS, signal), runtimeOnly => runtimeOnly ? invalidateMetadata(true) : invalidate(true), stop.signal, ctx.logger)
  return () => {
    stop.abort()
    clearTimeout(timer)
    clearTimeout(metadataTimer)
    for (const dispose of disposers) dispose()
  }
}
