  const kodeRelayPattern = /* @relayPattern */ null
  function parseRelay(data) {
    if (data.source?.kind !== 'agent-message' || !data.source.senderSessionId?.startsWith('kode:')) return undefined
    const raw = textContent(data.content)
    const match = kodeRelayPattern.exec(raw)
    if (!match || ((match[5] || match[6]) && match[1] !== (match[5] || match[6])) || data.source.senderSessionId !== `kode:${match[2].replace('/', ':')}`) return undefined
    let images
    try { images = JSON.parse(/^\[Kode image attachments: (.+)\]$/m.exec(match[4])?.[1] ?? '[]') } catch {}
    return { ...(images?.length ? { images } : {}), id: match[1], address: match[2], replyTo: match[3], ...relayTitlePrefix(match[4]) }
  }
  // Optional `[Kode message title: "<JSON string>"]` first line; anything malformed stays plain content.
  function relayTitlePrefix(text) {
    text = text.replace(/\r?\n\r?\n\[PA delivery audit\][\s\S]*$/, '')
    const match = /^\[Kode message title: ("(?:[^"\\\n]|\\.)*")\]\n/.exec(text)
    let title
    try { title = match && JSON.parse(match[1]) } catch {}
    return typeof title === 'string' && title.trim() && !/[\r\n]/.test(title) ? { title: title.trim(), content: text.slice(match[0].length) } : { content: text }
  }
  let namesSnapshot = { sessions: [], nodeId: undefined, error: '' }, namesPending, namesLastFetchedAt = 0
  let namesSnapshotPrint = JSON.stringify(namesSnapshot)
  let namesSettledHost, lastKnownLocalNodeId
  const NAMES_EVENT_THROTTLE_MS = 800
  const nameListeners = new Set()
  const namesStore = { subscribe: fn => { nameListeners.add(fn); return () => nameListeners.delete(fn) }, getSnapshot: () => namesSnapshot }
  async function refreshNames({ minIntervalMs = 0 } = {}) {
    const reqHost = (typeof transport === 'object' && typeof transport?.current === 'string' && transport.current.trim())
      ? transport.current.trim()
      : 'local'
    if (namesPending?.host === reqHost) return namesPending.promise
    if (minIntervalMs > 0 && namesLastFetchedAt > 0 && (!namesSettledHost || namesSettledHost === reqHost) && !namesSnapshot.error && (Date.now() - namesLastFetchedAt) < minIntervalMs) {
      return namesSnapshot
    }
    const read = { host: reqHost }
    namesPending = read
    read.promise = (async () => {
      let changed = false
      try {
        const response = await fetchHost('/api/kode/sessions', { credentials: 'same-origin', cache: 'no-store' })
        if (!response.ok) throw new Error('暂时无法读取会话名称')
        const next = { ...await parseHostJson(response), error: '' }
        if (namesPending === read) {
          namesLastFetchedAt = Date.now()
          namesSettledHost = reqHost
          if (reqHost === 'local' && typeof next.nodeId === 'string' && next.nodeId.trim()) {
            lastKnownLocalNodeId = next.nodeId.trim()
          }
          const print = JSON.stringify(next)
          if (print !== namesSnapshotPrint) { namesSnapshotPrint = print; namesSnapshot = next; changed = true }
        }
      } catch {
        if (namesPending === read) {
          const next = { ...namesSnapshot, error: '暂时无法读取会话名称' }
          const print = JSON.stringify(next)
          if (print !== namesSnapshotPrint) { namesSnapshotPrint = print; namesSnapshot = next; changed = true }
        }
      } finally {
        if (namesPending === read) {
          namesPending = undefined
          if (changed) for (const fn of nameListeners) fn()
        }
      }
    })()
    return read.promise
  }
  function useNames(sessions) {
    const paSummary = typeof usePaSummary === "function" ? usePaSummary() : null
    const emptyTreeLinks = useNames._emptyTreeLinks ??= Object.freeze([])
    const subscribeTreeFallback = useNames._subscribeTree ??= fn => {
      if (typeof sessionTreeStore !== 'object' || !sessionTreeStore?.listeners) return () => {}
      sessionTreeStore.listeners.add(fn)
      return () => { sessionTreeStore.listeners.delete(fn) }
    }
    const getTreeLinksFallback = useNames._getTreeLinks ??= () => (
      typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links)
        ? sessionTreeStore.links
        : emptyTreeLinks
    )
    const emptyLocalSubscribe = useNames._emptyLocalSubscribe ??= () => () => {}
    const zeroLocalSnapshot = useNames._zeroLocalSnapshot ??= () => 0
    const maxWatched = 256
    const hookRef = typeof useRef === 'function'
      ? useRef(null)
      : (typeof React === 'object' && typeof React?.useRef === 'function' ? React.useRef(null) : null)
    const list = sessions?.list
    let consumer = hookRef?.current ?? null
    if (!consumer || consumer.list !== list) {
      const next = {
        list,
        sigs: new Map(),
        version: 0,
        notify: null,
        getSnapshot: () => next.version,
        subscribe: typeof list?.subscribe === 'function'
          ? onStoreChange => {
            const hub = getLocalNamesHub(useNames, list)
            next.notify = onStoreChange
            hub.consumers.add(next)
            if (!hub.unsub) {
              const unsub = list.subscribe(hub.onChange)
              hub.unsub = typeof unsub === 'function' ? unsub : () => {}
            }
            if (next.sigs.size) {
              const byId = list.getSnapshot?.()?.byId
              let drifted = false
              for (const [sid, prevSig] of next.sigs) {
                const sig = localRowIdentitySignature(byId && Object.hasOwn(byId, sid) ? byId[sid] : undefined)
                if (sig !== prevSig) {
                  next.sigs.set(sid, sig)
                  drifted = true
                }
              }
              if (drifted) next.version += 1
            }
            return () => {
              if (next.notify === onStoreChange) next.notify = null
              hub.consumers.delete(next)
              if (hub.consumers.size === 0 && hub.unsub) {
                const unsub = hub.unsub
                hub.unsub = null
                unsub()
              }
            }
          }
          : emptyLocalSubscribe,
      }
      consumer = next
      if (hookRef) hookRef.current = next
    }
    const directory = useSyncExternalStore(namesStore.subscribe, namesStore.getSnapshot)
    useSyncExternalStore(consumer.subscribe, list ? consumer.getSnapshot : zeroLocalSnapshot)
    const local = typeof list?.getSnapshot === 'function' ? list.getSnapshot() : undefined
    const workspaceDirectory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && sessionTreeStore?.listeners && typeof useSyncExternalStore === 'function'
        ? useSyncExternalStore(subscribeTreeFallback, getTreeLinksFallback)
        : getTreeLinksFallback())
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    useEffect(() => { void refreshNames({ minIntervalMs: typeof NAMES_EVENT_THROTTLE_MS === 'number' ? NAMES_EVENT_THROTTLE_MS : 800 }) }, [])
    let committed = false
    const renderedLocalSigs = new Map()
    const touchWatched = (targetConsumer, sid, liveSig, minCapacity) => {
      if (targetConsumer.sigs.has(sid)) targetConsumer.sigs.delete(sid)
      targetConsumer.sigs.set(sid, liveSig)
      const limit = Math.max(maxWatched, minCapacity)
      while (targetConsumer.sigs.size > limit) {
        const oldest = targetConsumer.sigs.keys().next().value
        targetConsumer.sigs.delete(oldest)
      }
    }
    const watchLocalSession = (sid, renderedSig) => {
      if (!sid || !consumer) return
      if (!committed) {
        if (renderedLocalSigs.has(sid)) renderedLocalSigs.delete(sid)
        renderedLocalSigs.set(sid, renderedSig)
        return
      }
      if (hookRef && hookRef.current !== consumer) return
      const liveById = typeof list?.getSnapshot === 'function' ? list.getSnapshot()?.byId : undefined
      const liveRow = liveById && Object.hasOwn(liveById, sid) ? liveById[sid] : undefined
      touchWatched(consumer, sid, localRowIdentitySignature(liveRow), renderedLocalSigs.size)
    }
    useEffect(() => {
      committed = true
      if (!consumer || (hookRef && hookRef.current !== consumer) || !renderedLocalSigs.size) return
      const liveById = typeof list?.getSnapshot === 'function' ? list.getSnapshot()?.byId : undefined
      let drifted = false
      for (const [sid, renderedSig] of renderedLocalSigs) {
        const liveRow = liveById && Object.hasOwn(liveById, sid) ? liveById[sid] : undefined
        const liveSig = localRowIdentitySignature(liveRow)
        if (liveSig !== renderedSig) drifted = true
        touchWatched(consumer, sid, liveSig, renderedLocalSigs.size)
      }
      if (drifted) {
        consumer.version += 1
        consumer.notify?.()
      }
    })
    const resolveName = (nodeId, sessionId, { refreshOnMiss = true } = {}) => {
      const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
      // Watches and the task board write as Kode itself.
      if (sid.startsWith('kode:notice:')) return { name: 'Kode 通知', known: true, resolved: true }
      if (!sid) return { name: '会话名称暂不可用', known: false, resolved: false }

      const hostScope = resolvePeerHostScope(nodeId, { directory, workspaceDirectory })
      const { isLocalHost, isCurrentHost, viewingLocalHost, currentHostId, targetNode, rawNode } = hostScope

      // 1. Local session catalog (`local.byId`) — strictly local computer only
      const localRow = isLocalHost && viewingLocalHost && local?.byId && Object.hasOwn(local.byId, sid) ? local.byId[sid] : undefined
      if (isLocalHost && viewingLocalHost) watchLocalSession(sid, localRowIdentitySignature(localRow))
      const localTitle = localRow
        ? (cleanSessionTitle(localRow.title, sid)
          || cleanSessionTitle(localRow.displayTitle, sid)
          || cleanSessionTitle(localRow.projections?.values?.title, sid))
        : ''

      // 2. `/api/kode/sessions` directory (`directory.sessions`)
      const dirSessions = Array.isArray(directory?.sessions) ? directory.sessions : []
      const row = dirSessions.find(s => (
        String(s?.address?.session_id) === sid
        && (
          (targetNode && s?.address?.node_id === targetNode)
          || (rawNode && s?.address?.node_id === rawNode)
        )
      )) ?? (directory?.nodeId == null && isCurrentHost
        ? dirSessions.find(s => String(s?.address?.session_id) === sid)
        : undefined)
      if (paSummary && isPaPeerSession(paSummary, sid, row, localRow, local)) {
        return { name: paAsPartnerSubject(paSummary).name, known: true, resolved: true }
      }
      const rowTitle = cleanSessionTitle(row?.title, sid)

      // 3. Local host, current transport host, or matching remote host in `workspaceDirectory`
      const wsHosts = Array.isArray(workspaceDirectory?.hosts) ? workspaceDirectory.hosts : []
      const wsHost = isLocalHost
        ? wsHosts.find(item => item?.id === 'local')
        : isCurrentHost
          ? wsHosts.find(item => item && item.id !== 'local' && (item.id === currentHostId || item.node_id === currentHostId || (targetNode && (item.id === targetNode || item.node_id === targetNode))))
          : (rawNode ? wsHosts.find(item => item && item.id !== 'local' && (item.id === rawNode || item.node_id === rawNode)) : undefined)
      const wsRow = wsHost?.sessions?.find(item => String(item?.id) === sid)
      const wsTitle = wsRow
        ? (cleanSessionTitle(wsRow.title, sid)
          || cleanSessionTitle(wsRow.displayTitle, sid)
          || cleanSessionTitle(wsRow.projections?.values?.title, sid))
        : ''

      // 4. Partner roster (`useBotsData`, local only): main session -> bot name, child session -> session title
      let rosterTitle = '', rosterMatched = false
      if (isLocalHost && Array.isArray(roster?.bots)) {
        for (const bot of roster.bots) {
          if (!bot || typeof bot !== 'object') continue
          if (bot.main_session_id != null && String(bot.main_session_id) === sid) {
            rosterMatched = true
            rosterTitle = cleanSessionTitle(bot.name, sid)
              || cleanSessionTitle(bot.sessions?.find(item => String(item?.id) === sid)?.title, sid)
            if (rosterTitle) break
          }
          const botSession = bot.sessions?.find(item => String(item?.id) === sid)
          if (botSession) {
            rosterMatched = true
            rosterTitle = cleanSessionTitle(botSession.title, sid)
            if (rosterTitle) break
          }
        }
      }

      // 5. Session tree (`useSessionTreeLinks`, local `/api/kode/session-tree` links matching normalized `child`)
      let treeTitle = '', treeMatched = false
      if (isLocalHost && Array.isArray(treeLinks)) {
        for (const link of treeLinks) {
          if (!link || typeof link !== 'object') continue
          if (!matchesSessionTreeChild(link.child, sid)) continue
          treeMatched = true
          treeTitle = cleanSessionTitle(link.title, sid)
          if (treeTitle) break
        }
      }

      // IDs are routing addresses, never a human-facing substitute for names.
      const title = localTitle || rowTitle || wsTitle || rosterTitle || treeTitle
      if (title) return { name: title, known: true, resolved: true }

      if (refreshOnMiss && !row && isValidSessionIdForRefresh(sid)) {
        scheduleNamesMissRefresh(useNames, `${rawNode || targetNode || ''}/${sid}`, directory)
      }
      const known = Boolean(row || localRow || wsRow || rosterMatched || treeMatched)
      return {
        name: directory?.error || !known ? '会话名称暂不可用' : '未命名会话',
        known,
        resolved: false,
      }
    }
    const nameOf = (nodeId, sessionId) => resolveName(nodeId, sessionId).name
    nameOf.resolve = resolveName
    nameOf.avatar = (nodeId, sessionId) => resolveRelayPeerAvatar({
      nodeId,
      sessionId,
      names: directory, paSummary,
      local,
      workspaceDirectory,
      roster,
      avatarRules: avatarRules?.rules,
      avatars: avatarLibrary?.avatars,
      onWatchLocal: watchLocalSession,
    })
    return nameOf
  }
  function localRowIdentitySignature(row) {
    if (!row || typeof row !== 'object') return ''
    const title = typeof row.title === 'string' ? row.title : ''
    const displayTitle = typeof row.displayTitle === 'string' ? row.displayTitle : ''
    const projTitle = typeof row.projections?.values?.title === 'string' ? row.projections.values.title : ''
    const agent = row.agent
    let agentSig = ''
    if (typeof agent === 'string') {
      agentSig = agent
    } else if (agent && typeof agent === 'object') {
      const av = agent.avatar
      const avSig = typeof av === 'string' ? av : (av && typeof av === 'object' ? `${av.id ?? ''}\0${av.url ?? ''}` : '')
      agentSig = `${agent.id ?? ''}\0${agent.type ?? ''}\0${agent.name ?? ''}\0${avSig}`
    }
    const selection = row.projectionValues?.modelSelection ?? row.projections?.values?.modelSelection
    const model = selection?.pending?.model ?? selection?.next?.model ?? selection?.lastUsed?.model ?? row.model ?? ''
    return `1\0${title}\0${displayTitle}\0${projTitle}\0${agentSig}\0${row.agent_id ?? ''}\0${row.agent_type ?? ''}\0${model}`
  }
  function getLocalNamesHub(owner, list) {
    const hubs = owner._localHubs ??= new WeakMap()
    let hub = hubs.get(list)
    if (!hub) {
      const consumers = new Set()
      hub = {
        consumers,
        unsub: null,
        onChange() {
          const byId = list.getSnapshot?.()?.byId
          for (const consumer of [...consumers]) {
            if (!consumer.sigs.size) continue
            let dirty = false
            for (const [sid, prevSig] of consumer.sigs) {
              const nextSig = localRowIdentitySignature(byId && Object.hasOwn(byId, sid) ? byId[sid] : undefined)
              if (nextSig !== prevSig) {
                consumer.sigs.set(sid, nextSig)
                dirty = true
              }
            }
            if (dirty) {
              consumer.version += 1
              consumer.notify?.()
            }
          }
        },
      }
      hubs.set(list, hub)
    }
    return hub
  }
  function resolvePeerHostScope(nodeId, { directory, workspaceDirectory } = {}) {
    const rawNode = nodeId == null ? '' : String(nodeId).trim()
    const transportHost = typeof transport === 'object' && typeof transport?.current === 'string' ? transport.current.trim() : ''
    const wsCurrentHost = typeof workspaceDirectory?.current === 'string' ? workspaceDirectory.current.trim() : ''
    const currentHostId = (transportHost && transportHost !== 'local')
      ? transportHost
      : (wsCurrentHost && wsCurrentHost !== 'local')
        ? wsCurrentHost
        : 'local'
    const viewingLocalHost = currentHostId === 'local'
    const hosts = Array.isArray(workspaceDirectory?.hosts) ? workspaceDirectory.hosts : []
    const localWsHost = hosts.find(host => host && host.id === 'local')
    const confirmedLocalInWs = Boolean(
      rawNode
      && (
        (localWsHost && (
          localWsHost.node_id === rawNode
          || localWsHost.nodeId === rawNode
          || (Array.isArray(localWsHost.aliases) && localWsHost.aliases.includes(rawNode))
        ))
        || (typeof workspaceDirectory?.localNodeId === 'string' && workspaceDirectory.localNodeId === rawNode)
      ),
    )
    const matchingRemoteWsHost = rawNode
      ? hosts.find(host => host && host.id !== 'local' && (
        host.id === rawNode
        || host.node_id === rawNode
        || host.nodeId === rawNode
        || (Array.isArray(host.aliases) && host.aliases.includes(rawNode))
      ))
      : undefined
    const explicitRemote = Boolean(
      rawNode
      && rawNode !== 'local'
      && rawNode !== 'self'
      && (/^(?:ssh[:/]|remote[:/])/i.test(rawNode) || matchingRemoteWsHost),
    )
    const dirNodeId = typeof directory?.nodeId === 'string' && directory.nodeId.trim() ? directory.nodeId.trim() : undefined
    const dirMatchesCurrentHost = typeof namesSettledHost === 'string' ? namesSettledHost === currentHostId : true
    const knownLocalNodeId = typeof lastKnownLocalNodeId === 'string' && lastKnownLocalNodeId ? lastKnownLocalNodeId : undefined

    let isCurrentHost = false
    if (!rawNode || rawNode === 'self') {
      isCurrentHost = true
    } else if (rawNode === 'local') {
      isCurrentHost = viewingLocalHost
    } else if (dirMatchesCurrentHost && dirNodeId != null && rawNode === dirNodeId) {
      isCurrentHost = true
    } else if (!viewingLocalHost && (rawNode === currentHostId || (matchingRemoteWsHost && (matchingRemoteWsHost.id === currentHostId || matchingRemoteWsHost.node_id === currentHostId)))) {
      isCurrentHost = true
    } else if (viewingLocalHost && confirmedLocalInWs && !explicitRemote) {
      isCurrentHost = true
    }

    let isLocalHost = false
    if (!explicitRemote) {
      if (rawNode === 'local') {
        isLocalHost = true
      } else if (!rawNode || rawNode === 'self') {
        isLocalHost = viewingLocalHost
      } else if (confirmedLocalInWs) {
        isLocalHost = true
      } else if (viewingLocalHost && dirMatchesCurrentHost && dirNodeId != null && rawNode === dirNodeId) {
        isLocalHost = true
      } else if (knownLocalNodeId != null && rawNode === knownLocalNodeId) {
        isLocalHost = true
      }
    }

    const targetNode = (!rawNode || rawNode === 'self')
      ? (dirMatchesCurrentHost ? dirNodeId : undefined)
      : (rawNode === 'local' && viewingLocalHost && dirMatchesCurrentHost && dirNodeId)
        ? dirNodeId
        : rawNode

    return { isLocalHost, isCurrentHost, viewingLocalHost, currentHostId, targetNode, rawNode }
  }
  function matchesSessionTreeChild(linkChild, sessionId) {
    if (linkChild == null || !sessionId) return false
    const child = String(linkChild).trim()
    if (!child) return false
    if (child === sessionId) return true
    const stripPrincipal = id => (id.startsWith('kode:') && !id.startsWith('kode:notice:') ? id.slice(id.lastIndexOf(':') + 1) : id)
    const normChild = stripPrincipal(child), normSid = stripPrincipal(sessionId)
    return Boolean(normChild && normChild === normSid)
  }
  function isPlaceholderSessionTitle(value) {
    if (typeof value !== 'string') return true
    const trimmed = value.trim()
    if (!trimmed) return true
    const t = typeof kodeT === 'function' ? kodeT : key => key
    return trimmed === '会话名称暂不可用'
      || trimmed === '未命名会话'
      || trimmed === t('会话名称暂不可用')
      || trimmed === t('未命名会话')
  }
  function cleanSessionTitle(value, sessionId) {
    if (typeof value !== 'string') return ''
    const trimmed = value.trim()
    if (!trimmed || trimmed === sessionId) return ''
    if (/^session-[0-9a-f-]+$/i.test(trimmed) || /^mobile-[0-9a-f]{8,}$/i.test(trimmed)) return ''
    if (isPlaceholderSessionTitle(trimmed)) return ''
    return trimmed
  }
  function isValidSessionIdForRefresh(sessionId) {
    if (typeof sessionId !== 'string') return false
    const id = sessionId.trim()
    if (!id || id.length < 2 || id.length > 256) return false
    if (id.startsWith('kode:notice:')) return false
    if (/[\s\x00-\x1f]/.test(id)) return false
    if (id === '__proto__' || id === 'constructor' || id === 'prototype' || id === 'toString' || id === 'valueOf') return false
    return /^[A-Za-z0-9._:@/-]+$/.test(id)
  }
  function scheduleNamesMissRefresh(owner, missKey, directory) {
    const NAMES_MISS_REFRESH_MS = 2000
    if (typeof refreshNames !== 'function') return
    if (typeof document !== 'undefined' && document?.hidden) return
    if (typeof namesPending !== 'undefined' && namesPending) return
    const state = (owner._miss ??= { scheduled: false, lastAt: 0, snapshotRef: null, pendingKeys: new Set(), checkedKeys: new Set() })
    if (directory !== undefined && state.snapshotRef !== directory) {
      state.snapshotRef = directory
      state.checkedKeys.clear()
    }
    if (missKey && !directory?.error && state.checkedKeys.has(missKey)) return
    const now = Date.now()
    const fetchedAt = typeof namesLastFetchedAt === 'number' ? namesLastFetchedAt : 0
    const lastAt = Math.max(state.lastAt, fetchedAt)
    if (lastAt > 0 && (now - lastAt) < NAMES_MISS_REFRESH_MS) return
    if (missKey) state.pendingKeys.add(missKey)
    if (state.scheduled) return
    state.scheduled = true
    const run = () => {
      state.scheduled = false
      const queued = [...state.pendingKeys]
      state.pendingKeys.clear()
      if (typeof document !== 'undefined' && document?.hidden) return
      if (typeof namesPending !== 'undefined' && namesPending) return
      const firedAt = Date.now()
      const currentFetchedAt = typeof namesLastFetchedAt === 'number' ? namesLastFetchedAt : 0
      const prevAt = Math.max(state.lastAt, currentFetchedAt)
      if (prevAt > 0 && (firedAt - prevAt) < NAMES_MISS_REFRESH_MS) return
      state.lastAt = firedAt
      for (const key of queued) {
        if (state.checkedKeys.size >= 256) state.checkedKeys.clear()
        state.checkedKeys.add(key)
      }
      void refreshNames({ minIntervalMs: NAMES_MISS_REFRESH_MS })
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else Promise.resolve().then(run)
  }
  function normalizeRelayAvatarRef(raw) {
    if (!raw) return null
    if (typeof raw === 'string') {
      const id = raw.trim()
      return id ? { id } : null
    }
    if (typeof raw === 'object') {
      if (typeof raw.id === 'string' && raw.id.trim()) return raw
      if (raw.id == null && typeof raw.url === 'string' && raw.url.trim() && !/\/api\/kode\/avatars\/media\?[^#]*\btype=/.test(raw.url)) return raw
    }
    return null
  }
  function isPaPeerSession(summary, sid, row, localRow, local) {
    return row?.pa_main === true || localRow?.pa_main === true || row?.delegation_chain?.includes('pa')
      || resolvePaSessionAliases({ paState: summary.state, catalogById: local?.byId }).includes(sid)
  }

  function resolveRelayPeerAvatar({ paSummary, nodeId, sessionId, names, local, workspaceDirectory, roster, avatarRules, avatars, onWatchLocal }) {
    if (!sessionId || String(sessionId).startsWith('kode:notice:')) return null
    const hostScope = resolvePeerHostScope(nodeId, { directory: names, workspaceDirectory })
    const { isLocalHost, isCurrentHost, viewingLocalHost, currentHostId, targetNode, rawNode } = hostScope
    const sid = String(sessionId).trim()
    const row = (names?.sessions ?? []).find(s => (
      String(s?.address?.session_id) === String(sessionId)
      && (
        (targetNode && s?.address?.node_id === targetNode)
        || (rawNode && s?.address?.node_id === rawNode)
      )
    ))
    const wsHosts = Array.isArray(workspaceDirectory?.hosts) ? workspaceDirectory.hosts : []
    const wsHostObj = isLocalHost
      ? wsHosts.find(item => item?.id === 'local')
      : isCurrentHost
        ? wsHosts.find(item => item && item.id !== 'local' && (item.id === currentHostId || item.node_id === currentHostId || (targetNode && (item.id === targetNode || item.node_id === targetNode))))
        : (rawNode ? wsHosts.find(item => item && item.id !== 'local' && (item.id === rawNode || item.node_id === rawNode)) : undefined)
    const directoryRow = wsHostObj?.sessions?.find(item => String(item.id) === String(sessionId))
    const localRow = isLocalHost && viewingLocalHost && local?.byId && Object.hasOwn(local.byId, sid) ? local.byId[sid] : undefined
    if (isLocalHost && viewingLocalHost && sid && typeof onWatchLocal === 'function') {
      onWatchLocal(sid, localRowIdentitySignature(localRow))
    }
    if (paSummary && isPaPeerSession(paSummary, sid, row, localRow, local)) {
      return { kind: 'bot', bot: paAsPartnerSubject(paSummary) }
    }
    const bot = isLocalHost && typeof botOfSession === 'function' ? botOfSession(roster, sessionId) : undefined
    if (bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId)) return { kind: 'bot', bot }
    const botSessionRow = bot?.sessions?.find(item => String(item?.id) === String(sessionId))

    const explicitAvatar = normalizeRelayAvatarRef(row?.avatar ?? row?.avatar_id)
      ?? normalizeRelayAvatarRef(directoryRow?.agent?.avatar)
      ?? normalizeRelayAvatarRef(typeof localRow?.agent === 'object' ? localRow.agent?.avatar : null)
    const agentName = (typeof row?.agent === 'string' ? row.agent : row?.agent?.name)
      ?? directoryRow?.agent?.name
      ?? (typeof localRow?.agent === 'string' ? localRow.agent : localRow?.agent?.name)
      ?? botSessionRow?.agent
      ?? undefined
    const agentId = row?.agent_id
      ?? (typeof row?.agent === 'object' ? row.agent?.id : undefined)
      ?? directoryRow?.agent?.id
      ?? localRow?.agent_id
      ?? (typeof localRow?.agent === 'object' ? localRow.agent?.id : undefined)
      ?? botSessionRow?.agent_id
      ?? undefined
    const agentType = row?.agent_type
      ?? (typeof row?.agent === 'object' ? row.agent?.type : undefined)
      ?? directoryRow?.agent?.type
      ?? localRow?.agent_type
      ?? (typeof localRow?.agent === 'object' ? localRow.agent?.type : undefined)
      ?? botSessionRow?.agent_type
      ?? undefined
    const selection = localRow?.projectionValues?.modelSelection ?? localRow?.projections?.values?.modelSelection
    const model = row?.model
      ?? directoryRow?.model
      ?? selection?.pending?.model ?? selection?.next?.model ?? selection?.lastUsed?.model
      ?? localRow?.model
      ?? botSessionRow?.model
      ?? undefined

    if (!explicitAvatar && !agentId && !agentType && !agentName && !model) return null

    const agentInfo = typeof panelAgentProfile === 'function'
      ? panelAgentProfile({ agent: agentName, agent_id: agentId, agent_type: agentType }, { directoryRow, agents: roster?.agents })
      : { type: agentType ?? null, name: agentName ?? 'Agent', profile: agentType ? { type: agentType } : { type: 'custom' } }
    const resolvedProfile = typeof resolveProfileWithAvatarRules === 'function'
      ? resolveProfileWithAvatarRules({
        profile: agentInfo.profile,
        agentId: agentId || agentName || agentInfo.type,
        agentType: agentType || agentInfo.type,
        model,
        rules: avatarRules,
        avatars,
        explicitAvatar,
      })
      : (explicitAvatar ? { ...agentInfo.profile, avatar: explicitAvatar } : agentInfo.profile)
    const hasVisual = Boolean(resolvedProfile?.avatar?.id || resolvedProfile?.avatar?.url || agentInfo.type || resolvedProfile?.monogram)
    if (!hasVisual) return null
    return { kind: 'agent', profile: resolvedProfile, host: isLocalHost ? 'local' : (wsHostObj?.id ?? currentHostId) }
  }
  function renderRelayPeerAvatar(peerAvatar, size = 16) {
    if (!peerAvatar) return null
    if (peerAvatar.kind === 'bot' && peerAvatar.bot) {
      if (typeof BotAvatar !== 'undefined' && BotAvatar) {
        return h('span', { className: 'kode-relay-peer-avatar', 'aria-hidden': true },
          h(BotAvatar, { bot: peerAvatar.bot, size, showStatus: false }))
      }
      if (typeof AgentAvatar !== 'undefined' && AgentAvatar) {
        const profile = typeof botProfile === 'function'
          ? botProfile(peerAvatar.bot)
          : { type: 'custom', name: peerAvatar.bot.name, avatar: peerAvatar.bot.avatar ? { id: peerAvatar.bot.avatar } : null }
        return h('span', { className: 'kode-relay-peer-avatar', 'aria-hidden': true },
          h(AgentAvatar, { profile, host: 'local', size, status: 'idle' }))
      }
      return null
    }
    if (peerAvatar.kind === 'agent' && peerAvatar.profile && typeof AgentAvatar !== 'undefined' && AgentAvatar) {
      return h('span', { className: 'kode-relay-peer-avatar', 'aria-hidden': true },
        h(AgentAvatar, { profile: peerAvatar.profile, host: peerAvatar.host, size, status: 'idle' }))
    }
    return null
  }
  // Presentation only: match the complete authenticated incoming envelope, never
  // strip protocol-looking fragments from a substantive assistant answer.
  function matchesRelayEcho(text, raw) {
    return text === raw || (text.endsWith(raw) && /^[^\r\n:]{1,80}: $/.test(text.slice(0, -raw.length)))
  }
  function RelayEchoVisibility({ node, sessionId, useChat }) {
    const raw = textContent(node.data.content)
    const turn = node.location?.turn?.turn
    const keys = useChat(snapshot => {
      if (turn == null) return ''
      return snapshot.locations.getTurn(turn).filter(key => {
        const candidate = snapshot.nodes.get(key)
        if (candidate?.kind !== 'assistant-step' || candidate.data.status !== 'settled') return false
        const blocks = candidate.data.blocks
        if (!blocks?.length || blocks.some(block => block.kind !== 'text')) return false
        const text = blocks.map(block => block.text).join('')
        return matchesRelayEcho(text, raw)
      }).join('\n')
    })
    // rc.2's public chat data attributes let this remain a plugin without
    // replacing the native assistant renderer (and its reasoning/image seats).
    // Scope to this card's flow; encode every code point before building CSS.
    const quoted = value => `"${Array.from(String(value), ch => `\\${ch.codePointAt(0).toString(16)} `).join('')}"`
    const marker = `${sessionId}/${node.key}`
    const css = keys ? keys.split('\n').map(key => `[data-chat-flow]:has([data-kode-relay=${quoted(marker)}]) [data-chat-node-key=${quoted(key)}]{display:none}`).join('\n') : ''
    return h('span', { 'data-kode-relay': marker, hidden: true }, css && h('style', null, css))
  }
  // The projection's answered flag wins; otherwise only a received relay that names a sent request in its reply-to answers it. Delivery receipts never do.
  // The glyph shows direction only: whatever we sent flies out on the paper plane, whatever we received arrives as opened mail.
  const relayKinds = {
    waiting: { label: '等待对方回复', icon: IconPaperPlaneOutlineRegular },
    answered: { label: '已收到回复', icon: IconPaperPlaneOutlineRegular },
    sent: { label: '已发送', icon: IconPaperPlaneOutlineRegular },
    replied: { label: '已回复对方', icon: IconPaperPlaneOutlineRegular },
    reply: { label: '收到对方回复', icon: IconMailReadOutlineRegular },
    incoming: { label: '收到消息', icon: IconMailReadOutlineRegular },
    responded: { label: '收到消息 · 已回复', icon: IconMailReadOutlineRegular },
  }
  // The corner badge shows the outcome only, in the MR/TAPD badge style. A real reply (↩) and a delivery
  // receipt (ring / ? / ✕) never share a glyph; accepted and unknown receipts draw nothing.
  const relayBadges = {
    reply: { label: '' },
    fail: { label: status => `未送达：${(deliveryStatusLabels && Object.hasOwn(deliveryStatusLabels, status) ? deliveryStatusLabels[status] : undefined) ?? '通信未成功'}` },
    unknown: { label: () => '投递结果待确认，对方可能已收到' },
    ring: { label: status => (deliveryStatusLabels && Object.hasOwn(deliveryStatusLabels, status) ? deliveryStatusLabels[status] : undefined) ?? '正在投递' },
  }
  const deliveryBadges = { queued: 'ring', received: 'ring', delivering: 'ring', uncertain: 'unknown', rejected: 'fail', expired: 'fail' }
  // Priority: reply > fail > unknown > ring > none. A received message that names a reply-to (live or history) is a
  // real reply and wears ↩ on its envelope; a plain incoming message or a delivery receipt never does. A reply we
  // sent never shows ↩: it has no answer to wait for.
  function relayBadge(row, kind) {
    if (kind === 'answered' || kind === 'responded' || kind === 'reply') return { badge: 'reply' }
    if (row.direction !== 'sent') return {}
    const rawStatus = row.deliveryStatus ?? row.status
    const status = typeof rawStatus === 'string' ? rawStatus : ''
    const badge = Object.hasOwn(deliveryBadges, status) ? deliveryBadges[status] : undefined
    return badge ? { badge, label: relayBadges[badge].label(status) } : {}
  }
  // A received request shows ↩ only when this session sent a reply naming it, back to the same peer.
  function answeredBy(relays, id, nodeId, sessionId) {
    return Array.isArray(relays) && relays.some(row => row.direction === 'sent' && row.reply && row.replyTo === id && row.nodeId === nodeId && row.sessionId === sessionId)
  }
  function RelayDelegateIcon({ size = 16 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, 'data-relay-delegate-icon': '' },
      h('circle', { cx: 3.5, cy: 11.75, r: 1.65 }),
      h('path', { d: 'M3.5 10.1V6.75A2.25 2.25 0 0 1 5.75 4.5h7M10.5 2.25 12.75 4.5 10.5 6.75' }))
  }
  function relayIcon(key, badge, icon) {
    const delegated = key === 'delegated' || icon === 'delegated'
    const Glyph = typeof icon === 'function' ? icon : (delegated ? RelayDelegateIcon : (relayKinds[key]?.icon ?? IconPaperPlaneOutlineRegular))
    return h('span', { className: 'kode-relay-icon', 'data-relay-kind': delegated ? 'delegated' : key, ...(delegated ? { 'data-relay-icon': 'delegated' } : {}), 'aria-hidden': true }, h(Glyph, { size: 16 }), ...badge ? [h('i', { className: 'kode-relay-badge', 'data-badge': badge })] : [])
  }

  // Agent prose reads as Markdown, but a panel body must stay quiet: images become
  // links (MarkdownText would fetch remote ones), single newlines keep their line
  // breaks, and underscores or asterisks inside bare paths stay literal.
  const fenceLine = /^ {0,3}(`{3,}|~{3,})/
  const barePath = /(^|[\s(（])((?:[~.]{0,2}\/|[A-Za-z]:\\)?[\w.@~-]+(?:[\\/][\w.@~-]+)+)/g
  function quietSpan(text) {
    return text.replace(/!\[/g, '[').replace(barePath, (match, lead, path) => path.includes('://') || !/[_*]/.test(path) ? match : lead + path.replace(/[_*]/g, '\\$&'))
  }
  // A code span closes only on the next backtick run of its opening length; a run
  // with no partner stays text. Each length's runs are visited once, so this is linear.
  function quietLine(line) {
    const runs = [...line.matchAll(/`+/g)], byLength = new Map(), next = new Map()
    runs.forEach((run, at) => { const list = byLength.get(run[0].length); if (list) list.push(at); else byLength.set(run[0].length, [at]) })
    let quiet = '', cursor = 0
    for (let at = 0; at < runs.length; at++) {
      const length = runs[at][0].length, list = byLength.get(length)
      let index = next.get(length) ?? 0
      while (index < list.length && list[index] <= at) index++
      next.set(length, index)
      if (index === list.length) continue
      const close = runs[list[index]], end = close.index + length
      quiet += quietSpan(line.slice(cursor, runs[at].index)) + line.slice(runs[at].index, end)
      cursor = end; at = list[index]
    }
    return quiet + quietSpan(line.slice(cursor))
  }
  function quietMarkdown(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
    let open = null
    return lines.map((line, index) => {
      const found = line.match(fenceLine)?.[1]
      // A backtick fence's info string cannot hold backticks; ```x``` is an inline span.
      const marker = found?.[0] === '`' && line.slice(line.indexOf(found) + found.length).includes('`') ? undefined : found
      if (open) { if (marker && marker[0] === open[0] && marker.length >= open.length && !line.slice(line.indexOf(marker) + marker.length).trim()) open = null; return line }
      if (marker) { open = marker; return line }
      const quiet = quietLine(line)
      const next = lines[index + 1]
      return quiet.trim() && next?.trim() && !fenceLine.test(next) && !/\\$|\s{2}$/.test(quiet) ? `${quiet}  ` : quiet
    }).join('\n')
  }
  function PanelMarkdown({ text, className }) {
    const source = useMemo(() => {
      if (!String(text ?? '').trim()) return ''
      const quiet = quietMarkdown(text)
      return typeof localMarkdownFileLinks === 'function' ? localMarkdownFileLinks(quiet) : quiet
    }, [text])
    return source ? h('div', { className: ['kode-panel-markdown', className].filter(Boolean).join(' ') }, h(MarkdownText, { text: source, labels: markdownLabels, variant: 'compact', omitHtml: true })) : null
  }
  // Chat relay time (T2): today HH:mm, earlier this year M/D HH:mm, other years YYYY/M/D HH:mm; the hover names the
  // full minute and what it means. Missing or invalid times render nothing.
  function relayTime(ms, what, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= 0) return undefined
    const d = new Date(ms), today = new Date(now), pad = n => String(n).padStart(2, '0'), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    const short = d.toDateString() === today.toDateString() ? hm : d.getFullYear() === today.getFullYear() ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hm}`
    return { short, iso: d.toISOString(), hover: `${what} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}` }
  }
  const relayTimeNode = (time, slot) => h('time', { className: 'kode-relay-time', 'data-slot': slot, dateTime: time.iso, title: time.hover }, time.short)
  // Line 1: icon · title · time · chevron. Line 2: only the other end — From <sender> inbound, To <recipient>
  // outbound; this session is never named. The time sits at the title line end, one stable right column; a card
  // narrower than 481px moves it to the peer line end so the title keeps the width (both copies exist, CSS shows one).
  // The badge tells a failed relay once, by the red corner, and is named for screen readers here.
  function showPeerNavigationError() {
    const toast = document.createElement('div')
    toast.className = 'kode-navigation-error'
    toast.setAttribute('role', 'alert')
    toast.textContent = kodeT('无法打开此会话链接。')
    document.body.append(toast)
    setTimeout(() => toast.remove(), 5000)
  }
  async function openPeerSession(sessionId, { onError = showPeerNavigationError, host, avatarHint } = {}) {
    const targetHost = host ?? transport?.current ?? 'local'
    try {
      if (sessionId && typeof seedSidebarSessionWallpaperHint === 'function') {
        const directorySnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
        const botsData = typeof botsSnapshot === 'object' ? botsSnapshot?.data : undefined
        let hintInfo = avatarHint ?? (typeof resolveSidebarSessionAvatarHint === 'function'
          ? resolveSidebarSessionAvatarHint({
            hostId: targetHost,
            sessionId,
            directory: directorySnap,
            botsData,
          })
          : null)
        const peer = typeof namesSnapshot === 'object' && namesSnapshot.sessions?.find(row => String(row.address?.session_id) === String(sessionId)
          && (row.address?.node_id === targetHost || (targetHost === 'local' && row.address?.node_id === namesSnapshot.nodeId)))
        if (typeof paSummarySnap === 'object' && isPaPeerSession(paSummarySnap, String(sessionId), peer)) {
          hintInfo = { avatarId: paAsPartnerSubject(paSummarySnap).avatar, partnerMain: true, botId: 'pa', source: 'peer', rowKnown: true }
        }
        if ((!hintInfo || (!hintInfo.avatarId && !hintInfo.partnerMain)) && typeof resolveSessionAvatarState === 'function') {
          const dirRow = directorySnap?.hosts?.find?.(item => item.id === targetHost)?.sessions?.find?.(item => String(item?.id) === String(sessionId))
          const treeLinks = typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : []
          const catalogById = typeof avatarContext === 'object' ? avatarContext?.sessions?.list?.getSnapshot?.()?.byId : undefined
          const bot = targetHost === 'local' && typeof botOfSession === 'function' ? botOfSession(botsData, sessionId, catalogById, treeLinks) : undefined
          const resolved = resolveSessionAvatarState({
            sessionId,
            host: targetHost,
            row: dirRow,
            bot,
            roster: botsData,
            treeLinks,
            avatarRules: typeof avatarRulesState === 'object' ? avatarRulesState?.rules : undefined,
            avatarRulesLoaded: typeof avatarRulesState === 'object' ? avatarRulesState?.loaded : undefined,
            avatars: typeof avatarSnapshot === 'object' ? avatarSnapshot?.avatars : undefined,
          })
          if (resolved?.avatarId || resolved?.deferPartnerMain) {
            hintInfo = {
              avatarId: resolved.avatarId,
              partnerMain: Boolean(targetHost === 'local' && bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId)),
              botId: bot?.id ?? null,
              source: resolved.source || 'peer',
              rowKnown: Boolean(dirRow || resolved.avatarId),
            }
          }
        }
        if (hintInfo) seedSidebarSessionWallpaperHint(targetHost, sessionId, hintInfo)
      }
      await switchHost(targetHost, { sessionId, resume: true })
    } catch (error) {
      onError(error)
    }
  }
  function RelayToggle({ peer, peerAvatar, title, time, open, onToggle, kind, badge, state, icon }) {
    const label = peer.direction === 'to' ? ['To', '接收方'] : ['From', '发送方']
    const resolvedAvatar = peer?.avatar ?? peerAvatar
    const avatarNode = resolvedAvatar && typeof renderRelayPeerAvatar === 'function' ? renderRelayPeerAvatar(resolvedAvatar, 16) : null
    const directorySnap = typeof namesStore === 'object' ? namesStore?.getSnapshot?.() : undefined
    const workspaceSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
    const peerScope = typeof resolvePeerHostScope === 'function'
      ? resolvePeerHostScope(peer?.nodeId, { directory: directorySnap, workspaceDirectory: workspaceSnap })
      : { isCurrentHost: !peer?.nodeId || (directorySnap?.nodeId != null && peer.nodeId === directorySnap.nodeId) }
    const peerTitle = peer?.title ?? peer.name
    const remote = peer?.allowRemote && !peerScope.isCurrentHost && workspaceSnap?.hosts?.find(host =>
      host.id !== 'local' && host.online !== false && (host.id === peer.nodeId || host.node_id === peer.nodeId)
      && host.sessions?.some(session => String(session.id) === peer.sessionId))
    const canJump = Boolean(peer?.canJump !== false && peer?.sessionId && !String(peer.sessionId).startsWith('kode:notice:') && (peerScope.isCurrentHost || remote))
    const t = typeof kodeT === 'function' ? kodeT : (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key
    const jumpLabel = canJump ? t('跳转对端会话：{name}', { name: peer.name }) : undefined
    const toggleLabel = open ? t('收起消息：{title}', { title }) : t('展开消息：{title}', { title })
    const peerIdentity = [
      ...(avatarNode ? [avatarNode] : []),
      h('strong', { className: canJump ? 'kode-relay-peer-name' : undefined, title: peerTitle }, peer.name),
    ]
    return h('div', {
      className: 'kode-relay-toggle',
      title: state || undefined,
      onClick: event => { if (!event?.target?.closest?.('button,a')) onToggle?.(event) },
    },
      relayIcon(kind, badge, icon),
      h('span', { className: 'kode-relay-title' }, title),
      time && relayTimeNode(time, 'title'),
      h('button', {
        type: 'button',
        className: 'kode-relay-chevron-btn',
        'aria-expanded': open,
        'aria-label': toggleLabel,
        onClick: event => { event?.stopPropagation?.(); onToggle?.(event) },
      }, h(IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true })),
      h('span', { className: 'kode-relay-peer-line' },
        h('span', { className: 'kode-relay-peer-label', 'aria-label': label[1] }, label[0]),
        ...(canJump
          ? [h('button', {
            type: 'button',
            className: 'kode-relay-peer-link is-inline',
            title: jumpLabel,
            'aria-label': jumpLabel,
            onClick: event => {
              event?.stopPropagation?.()
              void openPeerSession(peer.sessionId, { host: remote?.id })
            },
          }, ...peerIdentity, h('span', { className: 'kode-relay-peer-ext', 'aria-hidden': true }, '↗'))]
          : peerIdentity),
        time && relayTimeNode(time, 'peer')),
      state && h('span', { className: 'kode-sr-only' }, `，${state}`))
  }
  // `time` is node.data.time: when the relay entered this conversation (the envelope carries no sender timestamp).
  function RelayCard({ relay, time, nameOf, allowRemote, sessionId, node, useChat, useProjection }) {
    const [open, setOpen] = useState(false)
    const relays = useProjection?.('kodeSessionPanel', state => state?.relays)
    const slash = relay.address.indexOf('/'), senderNode = slash >= 0 ? relay.address.slice(0, slash) : '', senderSession = slash >= 0 ? relay.address.slice(slash + 1) : relay.address
    const sender = nameOf(senderNode, senderSession)
    const senderAvatar = typeof nameOf?.avatar === 'function' ? nameOf.avatar(senderNode, senderSession) : null
    const kind = relay.replyTo ? 'reply' : answeredBy(relays, relay.id, senderNode, senderSession) ? 'responded' : 'incoming'
    const relayId = typeof relay?.id === 'string' && relay.id.trim() ? relay.id.trim() : undefined
    return h('section', { className: 'kode-relay', 'aria-label': '会话消息', 'data-kode-relay-id': relayId, 'data-open': open ? '' : undefined },
      useChat && h(RelayEchoVisibility, { node, sessionId, useChat }),
      h(RelayToggle, { peer: { direction: 'from', allowRemote, name: sender, avatar: senderAvatar, nodeId: senderNode, sessionId: senderSession }, title: relayTitle(relay), time: relayTime(time, '收到于'), open, onToggle: () => setOpen(!open), kind, badge: relayBadge({ direction: 'received' }, kind).badge, state: relayKinds[kind].label }),
      open && h('div', { className: 'kode-relay-detail' }, h(PanelMarkdown, { text: relay.content.replace(/^\[Kode image attachments: .+\]$/m, ''), className: 'kode-relay-body' }), relay.images?.length ? h(SessionImages, { images: relay.images }) : null),
    )
  }
  function HistoricalRelay({ sessions, ...props }) {
    const nameOf = useNames(sessions)
    return h(RelayCard, { ...props, nameOf })
  }
