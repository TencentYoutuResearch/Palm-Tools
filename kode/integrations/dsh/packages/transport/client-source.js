import { archiveFolders, desktopFiles } from './desktop-files.js'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { waitForSessionService } from './readiness.js'
import { createModelCatalogReader } from './model-catalog.js'
import { fetchWithLocalAppearance } from './preferences.js'
import { fetchWithWorkspaceSessionCreation } from './session-creation.js'
import { fetchWithBadGateway } from './bad-gateway.js'
import { showConnectionProgress } from './connection-progress.js'
import { installInterfacePreferences } from './interface.js'
import { installSessionNotifications } from './notifications.js'
import { openSessionTarget, openWorkspaceTarget, readHostSession, waitForWorkspaceBaseline } from './navigation.js'
export const inject = []

function sessionCatalogError(sessions) {
  // The public list omits refresh status in DSH alpha.3.
  const snapshot = sessions.manager?.getListSnapshot?.() ?? sessions.list.getSnapshot()
  if (snapshot.state === 'error') return new Error(snapshot.error?.message || '无法读取目标主机会话。')
}

export async function apply(ctx) {
  const interfacePreferences = installInterfacePreferences(ctx)
  const startup=new AbortController()
  ctx.effect(()=>()=>startup.abort(new Error('Host transport unloaded')),'kode.transport-startup')
  await waitForSessionService(fetch,startup.signal)
  if (!startup.signal.aborted) void interfacePreferences?.refresh?.()
  let current = 'local', switching = false, revision = 0
  let navigation, catalogTransition, previousWorkspaceItems, rememberedLocalSummary, catalogHost = current
  let priorSessionIds = new Set()
  const lastSessions = new Map()
  const listeners = new Set(), publish = () => { snapshot = { current, switching, revision, catalogHost, priorSessionIds }; for (const fn of listeners) fn() }
  let snapshot = { current, switching, revision, catalogHost, priorSessionIds }
  const desktop = globalThis.kodeDesktop?.filePath ? desktopFiles(globalThis, () => snapshot) : {}
  if (desktop.dispose) ctx.effect(() => desktop.dispose, 'kode.desktop-files')
  const pathFor = (input, host = current) => {
    const url = new URL(input, window.location.href)
    if (url.origin !== window.location.origin && !['ws:', 'wss:'].includes(url.protocol)) throw new Error('Unsupported cross-origin Host path')
    return host === 'local' ? url.pathname + url.search : `/api/kode/transport/${encodeURIComponent(host)}${url.pathname}${url.search}`
  }
  const fetchHost = (input, init, host = current) => fetch(pathFor(input, host), { ...init, credentials: 'same-origin' })
  // Remote Hosts stream their own client-hmr pluginEvents graph with Host-local
  // bundle revisions and plugin lists. Applying that graph on a browser page
  // served by the local Host tries to reload remote revisions from local /plugins/
  // (404) and tears down live client services (api-gateway, workspaces, sessions).
  const installModuleGuard = (scope, modules) => {
    const entries = modules?.entries
    if (!entries || typeof entries.sync !== 'function') return
    const hadOwnSync = Object.hasOwn(entries, 'sync')
    const hadOwnReload = Object.hasOwn(entries, 'reload')
    const originalSync = entries.sync
    const originalReload = entries.reload
    scope.effect(() => {
      entries.sync = function sync(graph) {
        if (current !== 'local') return Promise.resolve()
        return originalSync.call(this, graph)
      }
      if (typeof originalReload === 'function') {
        entries.reload = function reload(id, rev) {
          if (current !== 'local') return Promise.resolve()
          return originalReload.call(this, id, rev)
        }
      }
      return () => {
        if (hadOwnSync) entries.sync = originalSync
        else delete entries.sync
        if (typeof originalReload === 'function') {
          if (hadOwnReload) entries.reload = originalReload
          else delete entries.reload
        }
      }
    }, 'kode.transport-module-guard')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['modules'], scope => installModuleGuard(scope, scope.modules))
  else installModuleGuard(ctx, ctx.get?.('modules'))
  // The DSH file upload service captures its binary fetch carrier when the connection starts.
  ctx.effect(() => {
    const previous = globalThis.__DSH_FILE_UPLOAD__
    const hooks = { ...previous, fetch: (input, init) => {
      const host = current
      return previous?.fetch ? previous.fetch(host === 'local' ? input : pathFor(input, host), init) : fetchHost(input, init, host)
    } }
    globalThis.__DSH_FILE_UPLOAD__ = hooks
    return () => {
      if (globalThis.__DSH_FILE_UPLOAD__ !== hooks) return
      if (previous === undefined) delete globalThis.__DSH_FILE_UPLOAD__
      else globalThis.__DSH_FILE_UPLOAD__ = previous
    }
  }, 'kode.transport-file-upload')
  const readModelCatalog = createModelCatalogReader()
  const carrier = globalThis.__DSH_TRANSPORT__
  installConnection(ctx, { location: window.location, transport: {
    ...carrier,
    fetch: (input, init) => {
      const host = current
      const sendHost = (target, options, targetHost = host) =>
        fetchWithBadGateway(target, options, { host: targetHost, send: fetchHost })
      return readModelCatalog(input, init, `${host}:${revision}`, (path, request) =>
        fetchWithWorkspaceSessionCreation(path, request, (target, options) =>
          fetchWithLocalAppearance(target, options, { current: host, send: sendHost })))
    },
    createWebSocket: input => {
      const base = carrier?.streamBaseUrl ?? window.location.href
      const original = new URL(input, base)
      const url = new URL(current === 'local' ? original.pathname + original.search : `/api/kode/transport-ws?host=${encodeURIComponent(current)}&path=${encodeURIComponent(original.pathname + original.search)}`, base)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return carrier?.createWebSocket ? carrier.createWebSocket(url.href) : new WebSocket(url)
    },
  } })
  const ready = (previous, signal) => new Promise((resolve, reject) => {
    let unsubscribe = () => {}
    const done = error => { unsubscribe(); clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve() }
    const check = () => { const value = ctx.connection.generation.getSnapshot(); if (value && value.id !== previous) done() }
    const abort = () => done(signal.reason ?? new Error('Host switch cancelled'))
    const timer = setTimeout(() => done(new Error('连接主机超时，请重试。')), 20000)
    unsubscribe = ctx.connection.generation.subscribe(check)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    else check()
  })
  function watchCatalogs(host, previousItems) {
    const controller = new AbortController()
    catalogTransition = controller
    previousWorkspaceItems = previousItems
    const { signal } = controller
    const sessions = ctx.get('sessions'), workspaces = ctx.get('workspaces')
    // DSH starts the same single-flight session refresh on generation ready.
    const sessionCatalog = Promise.resolve().then(() => sessions.refresh())
    const workspaceCatalog = waitForWorkspaceBaseline(workspaces.list, previousItems, signal)
    void Promise.all([sessionCatalog, workspaceCatalog]).then(() => {
      if (signal.aborted || current !== host || sessionCatalogError(sessions)) return
      catalogHost = host
      publish()
    }).catch(() => {})
    return sessionCatalog
  }

  const service = {
    desktop,
    archiveFolders,
    get current() { return current }, path: pathFor, fetch: fetchHost,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }, getSnapshot: () => snapshot,
    async select(host, target = {}) {
      if (switching) throw new Error('正在切换主机，请稍候。')
      const ui = ctx.get('uiWorkspace'), layout = ctx.get('layout'), sessions = ctx.get('sessions'), workspaces = ctx.get('workspaces')
      if (!ui || !layout || !sessions || !workspaces) throw new Error('工作区尚未就绪。')
      navigation?.abort(new Error('Host navigation superseded'))
      navigation = new AbortController()
      const signal = navigation.signal
      let opened, catalogRead = false
      if (host !== current) {
        let hideProgress
        const progressTimer = setTimeout(() => {
          hideProgress = showConnectionProgress(host === 'local' ? '正在返回此计算机…' : '正在连接 SSH 主机…')
        }, 350)
        switching = true; publish()
        const previousHost = current
        const previousList = sessions.list.getSnapshot()
        if (catalogHost === current) {
          const selected = Object.values(previousList.byId).find(row => row.retainedBy?.mainView > 0)
          if (selected) lastSessions.set(current, selected.id)
          else lastSessions.delete(current)
          if (current === 'local') {
            // Seed only a regular conversation admitted by this local Host.
            // The new native stream still authenticates and reads its history.
            const archived = workspaces.list.getSnapshot().archivedSessionIds
            rememberedLocalSummary = selected?.cwd && selected.blank === false && !selected.origin
              && !archived?.includes(selected.id) ? {
                sessionId: selected.id, cwd: selected.cwd, updatedAt: selected.updatedAt,
                agentAvailable: false, running: false, blank: false,
              } : undefined
          }
        }
        const remembered = !target.sessionId && !target.workspaceId && !target.create ? lastSessions.get(host) : undefined
        const id = !target.resume && (target.sessionId ?? remembered)
        const warmLocal = host === 'local' && id && id === remembered && rememberedLocalSummary?.sessionId === id
        try {
          if (host !== 'local') {
            const response = await fetch('/api/kode/project-hosts', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'prepare', id: host }), signal })
            const value = await response.json(); if (!response.ok) throw new Error(value.error ?? '无法连接主机。')
          }
          const lookup = id && !warmLocal && readHostSession(id, host, fetchHost, signal)
          if (typeof ui.clearMain !== 'function') throw new Error('当前 dsh 版本不支持主机会话释放。')
          layout.beginNavigation()
          ui.clearMain()
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          signal.throwIfAborted()
          const generation = ctx.connection.generation.getSnapshot()?.id
          const previousItems = workspaces.list.getSnapshot().items
          const staleSessions = sessions.list.getSnapshot()
          const previousIds = new Set(staleSessions.ids ?? Object.keys(staleSessions.byId))
          catalogTransition?.abort()
          catalogHost = null
          priorSessionIds = previousIds
          current = host; revision++; publish()
          const connectionReady = ready(generation, signal)
          ctx.connection.reconnect(); await connectionReady
          const sessionCatalog = watchCatalogs(host, previousItems)
          const found = warmLocal ? { summary: rememberedLocalSummary } : lookup && await lookup
          signal.throwIfAborted()
          const catalog = ctx.get('sessions')
          if (found && catalog?.handleSessionAdded && (target.sessionId || !found.archived)) {
            catalog.handleSessionAdded(found.summary)
            opened = found.summary.sessionId
          } else if (target.sessionId && !target.resume) {
            await sessionCatalog
            signal.throwIfAborted()
            catalogRead = true
            // An older Host requires a complete baseline instead of a single
            // lookup. Never open a row merely because it survived the reconnect.
            const refreshError = sessionCatalogError(catalog)
            if (refreshError) throw refreshError
            const row = catalog.list.getSnapshot().byId[target.sessionId]
            if (row && previousIds.has(target.sessionId)) {
              const remote = ctx.get('remote')
              const result = await remote?.session?.list({})
              signal.throwIfAborted()
              if (!result?.ok || !result.value.items.some(item => item.sessionId === target.sessionId)) {
                throw new Error('当前主机的 DSH 目录中找不到此会话。')
              }
            }
          }
        } catch (error) {
          if (!signal.aborted && current !== previousHost) {
            catalogTransition?.abort()
            const interruptedList = ctx.get('sessions').list.getSnapshot()
            priorSessionIds = new Set(interruptedList.ids ?? Object.keys(interruptedList.byId))
            const interruptedItems = ctx.get('workspaces').list.getSnapshot().items
            current = previousHost; revision++; publish()
            const generation = ctx.connection.generation.getSnapshot()?.id
            const reconnect = ready(generation, signal)
            ctx.connection.reconnect()
            void reconnect.then(() => { if (!signal.aborted && current === previousHost) watchCatalogs(previousHost, interruptedItems) }).catch(() => {})
          }
          throw error
        } finally { clearTimeout(progressTimer); hideProgress?.(); switching = false; publish() }
      }
      signal.throwIfAborted()
      if (opened) {
        ctx.get('layout').beginNavigation()
        await ctx.get('uiWorkspace').openSession(opened)
        lastSessions.set(host, opened)
      } else if (target.sessionId) {
        await openSessionTarget(ctx, target, signal, catalogRead ? undefined : fetchHost, catalogRead)
        lastSessions.set(host, target.sessionId)
      } else if (target.workspaceId) {
        if (catalogHost !== host) {
          const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)])
          try {
            await waitForWorkspaceBaseline(ctx.get('workspaces').list, previousWorkspaceItems, waitSignal)
          } catch (error) {
            signal.throwIfAborted()
            if (waitSignal.aborted) throw new Error('工作区目录读取超时。')
            throw error
          }
        }
        await openWorkspaceTarget(ctx, target, signal)
      } else if (target.create) {
        window.dispatchEvent(new CustomEvent('kode-create-project', { detail: { name: target.name ?? '' } }))
      }
    },
  }
  ctx.provide('kodeTransport', service)
  installSessionNotifications(ctx, service)
  ctx.effect(() => () => { navigation?.abort(new Error('Host transport unplugged')); catalogTransition?.abort(); listeners.clear() }, 'kode.transport')
}
