  function NativeMediaReference({ node, raw, sessionId, interactive, usePathPresence, resolveFilePath, kind }) {
    const authored = node.data.path
    const host = transport?.current ?? 'local'
    const local = host === 'local' && sessionId != null && sessionId !== ''
    const presence = usePathPresence(authored)
    const [resolved, setResolved] = useState(null)
    useEffect(() => {
      if (!local) return
      let active = true
      void probeMediaReference({ host, sessionId, path: authored }).then(info => {
        if (active && info?.absolutePath) setResolved({ sessionId, authored, info })
      })
      return () => { active = false }
    }, [host, sessionId, authored, local])
    const info = resolved?.sessionId === sessionId && resolved?.authored === authored ? resolved.info : null
    if (local ? !info : presence !== 'present') return h(UserTextRun, { text: raw })
    const path = local ? info.absolutePath : resolveFilePath?.(authored) ?? workspaceReferencePath(mediaSessionDirectory(sessionId), authored)
    const file = { path, sessionId, host, kind: local ? info.kind : kind }
    const open = () => {
      if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(file)) return
      return openConversationPreview(file)
    }
    return h(ReferenceChip, {
      appearance: file.kind === 'directory' ? 'folder' : 'file', label: node.data.label, title: raw,
      contextMenuProps: interactive ? remoteMediaTrigger(file, open) : undefined,
      onActivate: interactive ? open : undefined,
    })
  }

  function NativeFileReference({ native, ...props }) {
    const { openFile, resolveFilePath, sessionId } = props
    const wrappedOpenFile = useCallback(path => {
      const host = transport?.current ?? 'local'
      const resolved = resolveFilePath?.(path) ?? workspaceReferencePath(mediaSessionDirectory(sessionId), path)
      if (typeof maybeOpenLocalHtmlExternally === 'function'
        && maybeOpenLocalHtmlExternally({ path: resolved, sessionId, host, kind: 'file' })) return
      return openFile?.(path)
    }, [openFile, resolveFilePath, sessionId])
    return h(native, { ...props, openFile: openFile ? wrappedOpenFile : openFile })
  }

  function workspaceReferencePath(cwd, path) {
    if (!cwd || /^(?:~[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(path)) return path
    return cwd.replace(/[\\/]+$/, '') + '/' + path.replace(/^(?:\.[\\/])+/, '')
  }

  function mediaSessionDirectory(sessionId) {
    const snapshot = avatarContext?.sessions?.list.getSnapshot()
    return snapshot?.projectionsBySession?.[sessionId]?.values?.workingDirectory
      ?? snapshot?.byId?.[sessionId]?.projectionValues?.workingDirectory
      ?? snapshot?.byId?.[sessionId]?.cwd
  }

  function normalizeMediaReference(value) {
    if (typeof value !== 'string') return ''
    if (/^file:\/\//i.test(value)) {
      try {
        const url = new URL(value)
        if (url.hostname && url.hostname !== 'localhost') return value
        const path = decodeURIComponent(url.pathname)
        return /^\/[A-Za-z]:[/\\]/.test(path) ? path.slice(1) : path
      } catch { return value }
    }
    const stripped = value.replace(/^\/([A-Za-z]:[/\\])/, '$1').replace(/^(?:\.[\\/])+/, '').replace(/[\\/]+$/, '') || value
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(stripped)) {
      const cleanHtml = stripped.replace(/[?#].*$/, '')
      if (cleanHtml !== stripped && /\.html?$/i.test(cleanHtml)) return cleanHtml
    }
    return stripped
  }

  function registeredMediaPath(value, workspaces) {
    const [name, ...rest] = value.split('/')
    const matches = workspaces.filter(row => row.path && (row.name === name || row.path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) === name))
    if (matches.length === 1) return workspaceReferencePath(matches[0].path, rest.join('/')).replace(/\/$/, '')
  }

  const mediaStatCache = new Map()
  const mediaStatQueue = []
  let activeMediaStats = 0

  function probeMediaReference(file, action = 'stat') {
    const key = JSON.stringify([action, file.host, file.node?.device_id, file.sessionId, file.path])
    const cached = mediaStatCache.get(key)
    if (cached && cached.until > Date.now()) return cached.result
    if (mediaStatQueue.length >= 256) return Promise.resolve(null)
    const entry = { until: Infinity, result: null }
    entry.result = new Promise(resolve => {
      mediaStatQueue.push(async () => {
        try {
          const response = await fetchHost(workspaceFileUrl(file, action), { signal: AbortSignal.timeout(3000) }, file.host)
          const info = response.ok ? await response.json() : null
          entry.until = Date.now() + (info ? 30000 : 5000)
          resolve(info)
        } catch {
          entry.until = Date.now() + 5000
          resolve(null)
        }
      })
    })
    mediaStatCache.delete(key)
    mediaStatCache.set(key, entry)
    if (mediaStatCache.size > 1024) mediaStatCache.delete(mediaStatCache.keys().next().value)
    drainMediaStats()
    return entry.result
  }

  function drainMediaStats() {
    while (activeMediaStats < 4 && mediaStatQueue.length) {
      activeMediaStats++
      void mediaStatQueue.shift()().finally(() => { activeMediaStats--; drainMediaStats() })
    }
  }

  function useMediaWorkspaceCatalog(sessionId, cwd, host, device) {
    const roster = useBotsData()
    const links = useLinkedSessions()
    if (device || host !== 'local') return { workspaces: [], partner: false }
    const registry = avatarContext?.get?.('workspaces')?.list?.getSnapshot()?.items ?? []
    const sessions = avatarContext?.sessions?.list.getSnapshot()?.byId ?? {}
    const seen = new Set()
    let id = String(sessionId ?? '')
    while (id && !seen.has(id)) {
      seen.add(id)
      const row = sessions[id]
      const directory = id === String(sessionId) ? cwd : row?.cwd
      const bot = roster?.bots?.find(bot => bot.main_session_id === id || bot.main_session?.session_id === id
        || bot.sessions?.some(session => session.id === id))
        ?? roster?.bots?.find(bot => directory && bot.home && (directory === bot.home || directory.startsWith(bot.home + '/')))
      if (bot) {
        const paths = [...new Set([cwd, bot.default_cwd, ...(bot.workspaces ?? [])].filter(Boolean))]
        return { partner: true, workspaces: paths.map(path => registry.find(row => row.path === path) ?? { path }) }
      }
      id = String(row?.parentSessionId ?? links.find(link => String(link.child) === id)?.parent ?? '')
    }
    return { workspaces: registry, partner: false }
  }

  function useMediaReferences({ texts, host, sessionId, device, cwd, resolveFilePath, produced, streaming }) {
    const [probed, setProbed] = useState(null)
    const latest = useRef(null)
    latest.current = { resolveFilePath, produced, device }
    const textKey = texts.join('\0')
    const pattern = /(?<!`)`([^`\n]{1,240})`(?!`)|!?\[[^\]\n]*\]\(([^()\s]{1,240})\)/g
    const producedKey = JSON.stringify(produced ? [...textKey.matchAll(pattern)].map(match =>
      produced.resolve(normalizeMediaReference((match[1] ?? match[2]).trim()))?.title ?? null) : [])
    const { workspaces, partner } = useMediaWorkspaceCatalog(sessionId, cwd, host, device)
    const workspaceKey = JSON.stringify(workspaces.map(({ name, title, path }) => ({ name: title ?? name, path })))
    const deviceId = device?.device_id
    const inputKey = JSON.stringify([textKey, host, sessionId, deviceId, cwd, streaming, workspaceKey, producedKey, partner])
    useEffect(() => {
      if (streaming) return
      const controller = new AbortController()
      const timer = setTimeout(async () => {
        const { resolveFilePath, produced, device } = latest.current
        const workspaces = JSON.parse(workspaceKey)
        const candidates = new Set()
        const bare = new Set()
        const rootName = cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)
        for (const text of textKey.split('\0')) {
          const matches = text.matchAll(pattern)
          for (const match of matches) {
            const value = normalizeMediaReference((match[1] ?? match[2]).trim())
            if (!value || /^-|^[a-z][\w+.-]*:\/\//i.test(value) || /[\x00-\x1f]/.test(value) || value.split(/\s+/).length > 8) continue
            if (produced?.resolve(value) || value === rootName || registeredMediaPath(value, workspaces)) candidates.add(value)
            else if (/[\\/]/.test(value) || /\.(?:rs|js|jsx|mjs|cjs|ts|tsx|json|yaml|yml|toml|ini|cfg|conf|py|sh|go|css|html?|md|txt|csv|pdf|zip|png|jpe?g|gif|webp|bmp|avif|mp4|webm|mov|m4v|mkv|avi|3gp)$/i.test(value)) candidates.add(value)
            else if (/^[\w.-]+$/.test(value) && bare.size < 32) bare.add(value)
            if (candidates.size >= 32) break
          }
          if (candidates.size >= 32) break
        }
        if (partner) {
          for (const name of bare) {
            if (candidates.size >= 32) break
            candidates.add(name)
          }
        } else if (bare.size && candidates.size < 32) {
          const listing = await probeMediaReference({ host, node: device, sessionId, path: '.' }, 'list')
          for (const entry of listing?.entries ?? []) {
            if (bare.has(entry.name)) candidates.add(entry.name)
            if (candidates.size >= 32) break
          }
        }
        if (controller.signal.aborted) return
        const refs = await Promise.all([...candidates].map(async value => {
          const authoredPath = produced?.resolve(value)?.title ?? value
          const file = { host, node: device, sessionId, path: value === rootName ? cwd : registeredMediaPath(authoredPath, workspaces) ?? (/^~[\\/]/.test(authoredPath) ? authoredPath : resolveFilePath?.(authoredPath) ?? workspaceReferencePath(cwd, authoredPath)) }
          // Only the Host has the complete, ordered local search roots.
          const paths = partner ? [authoredPath, registeredMediaPath(authoredPath, workspaces)].filter(Boolean)
            : !device && host === 'local' ? [authoredPath, file.path] : [file.path]
          for (const path of new Set(paths)) {
            const info = await probeMediaReference({ ...file, path })
            if (info) return [value, { ...file, path: info.absolutePath ?? path, kind: info.kind }]
          }
          return [value, null]
        }))
        if (!controller.signal.aborted) {
          const files = new Map(refs.filter(([, file]) => file))
          files.partner = partner
          setProbed({ inputKey, refs: files })
        }
      }, 120)
      return () => { clearTimeout(timer); controller.abort() }
    }, [inputKey, textKey, host, sessionId, cwd, streaming, workspaceKey, producedKey, partner])
    return !streaming && probed?.inputKey === inputKey ? probed.refs : null
  }

  function RemoteMediaMarkdown({ text, streaming = false, file, preview, addReference }) {
    const delegate = typeof useMarkdownDelegate === 'function' ? useMarkdownDelegate() : undefined
    const normalizedText = useMemo(() => typeof text === 'string' && typeof localMarkdownFileLinks === 'function'
      ? localMarkdownFileLinks(text) : text, [text])
    const texts = useMemo(() => [text], [text])
    const resolveFilePath = useCallback(path => path, [])
    const refs = useMediaReferences({ texts, host: file.host, sessionId: file.sessionId, cwd: file.cwd ?? mediaSessionDirectory(file.sessionId), device: file.node, resolveFilePath, streaming })
    const fileMentions = useMemo(() => refs && { resolve(value) {
      const child = refs.get(normalizeMediaReference(value))
      if (!child) return undefined
      const openPreview = () => preview(child)
      const open = () => {
        if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(child)) return
        openPreview()
      }
      return { label: value, title: child.path, open, contextMenuProps: remoteMediaTrigger(child, openPreview, addReference) }
    } }, [refs, preview, addReference])
    const fileImages = {
      resolve(path) {
        const child = refs?.get(normalizeMediaReference(path))
        if (child?.kind !== 'image') return undefined
        const url = conversationMediaSource(child)
        return transport?.path(url, child.host ?? 'local') ?? url
      },
      labels: {
        open: kodeT('文件预览'),
        dialog: kodeT('文件预览'),
        close: kodeT('关闭'),
        loading: kodeT('正在读取…'),
        failed: kodeT('无法加载此文件，请检查文件路径和格式。'),
      },
    }
    return h(MarkdownDelegateProvider, {
      ...delegate,
      openFile: (path, options) => {
        const child = refs?.get(normalizeMediaReference(path))
        if (child) {
          if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(child)) return
          return preview(child)
        }
        const htmlPath = typeof normalizeLocalHtmlPath === 'function' ? normalizeLocalHtmlPath(path) : null
        if (htmlPath && typeof maybeOpenLocalHtmlExternally === 'function'
          && maybeOpenLocalHtmlExternally({ ...file, path: htmlPath })) return
        return delegate?.openFile?.(path, options)
      },
      getTriggerProps: ({ path } = {}) => {
        const child = refs?.get(normalizeMediaReference(path))
        return child ? remoteMediaTrigger(child, () => preview(child), addReference) : undefined
      },
      fileImages,
    }, h(MarkdownText, { text: normalizedText, streaming, labels: markdownLabels, fileMentions: fileMentions ?? undefined }))
  }

  function remoteMediaTrigger(file, open, addReference) {
    const target = () => file.kind === 'image' && !file.path && file.url
      ? { kind: 'image', value: { url: new URL(file.url, document.baseURI).href, name: file.name } }
      : { kind: 'kode.remote-media', value: { file, open, addReference } }
    return { ...mediaMenuTrigger(target), 'data-kode-kind': file.kind }
  }

  function mediaMenuTrigger(getTarget) {
    const show = (event, x, y) => {
      const menus = avatarContext?.get('contextMenus')
      if (!menus || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.focus?.({ preventScroll: true })
      menus.open(getTarget(), { x, y })
    }
    return {
      tabIndex: 0,
      onContextMenu: event => {
        const rect = event.clientX === 0 && event.clientY === 0 ? event.currentTarget.getBoundingClientRect() : undefined
        show(event, rect?.left ?? event.clientX, rect?.bottom ?? event.clientY)
      },
      onKeyDown: event => {
        if (event.defaultPrevented || event.repeat || event.nativeEvent?.isComposing || event.ctrlKey || event.altKey || event.metaKey
          || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return
        const rect = event.currentTarget.getBoundingClientRect()
        show(event, rect.left, rect.bottom)
      },
    }
  }

  function AssistantMediaReferences({ native, ...props }) {
    const { node, sessionId, resolveFilePath, fileMentions, useTurnData, openFile } = props
    const delegate = useMarkdownDelegate()
    const host = transport?.current ?? 'local'
    const cwd = props.cwd ?? mediaSessionDirectory(sessionId)
    const resolvePath = path => resolveFilePath?.(path) ?? workspaceReferencePath(cwd, path)
    const texts = useMemo(() => node.data.blocks.filter(block => block.kind === 'text').map(block => block.text), [node.data.blocks])
    const turn = node.location?.turn
    const tail = useTurnData('turn-tail')
    const finalNode = node.data.finalNode
    const isTail = finalNode !== undefined && tail?.closing?.finalNode.seq === finalNode.seq
    const produced = useMemo(() => isTail && turn?.status === 'closed'
      ? fileMentions?.({ turn, seq: finalNode.seq, openFile }, () => undefined)
      : undefined, [isTail, turn, finalNode, openFile, fileMentions])
    const probed = useMediaReferences({ texts, host, sessionId, cwd, resolveFilePath, produced,
      streaming: node.data.status !== 'settled' || turn?.status !== 'closed' })
    const previewFile = path => {
      const normalized = normalizeMediaReference(path)
      const file = probed?.get(normalized) ?? [...(probed?.values() ?? [])].find(row => row.path === normalized)
      return file && { ...file, host, sessionId }
    }
    const trigger = file => remoteMediaTrigger(file, () => openConversationPreview(file))
    const mentions = (owner, triggers) => {
      const existingMentions = isTail ? fileMentions?.(owner, triggers) : undefined
      return { resolve(value) {
        const existing = existingMentions?.resolve(value)
        const file = previewFile(value)
        if (existing && !file && !probed?.partner) {
          const targetFile = { host, sessionId, kind: 'file', path: resolvePath(existing.title || value) }
          const open = () => {
            if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(targetFile)) return
            return existing.open?.()
          }
          const contextMenuProps = existing.contextMenuProps
          const fallback = contextMenuProps?.onContextMenu ? contextMenuProps : {
            ...contextMenuProps,
            ...remoteMediaTrigger(targetFile, existing.open),
          }
          return { ...existing, open, contextMenuProps: { ...fallback, 'data-kode-kind': 'file' } }
        }
        if (!file) return undefined
        return { label: existing?.label ?? value, title: file.path,
          open: () => {
            if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(file)) return
            openConversationPreview(file)
          },
          contextMenuProps: trigger(file) }
      } }
    }

    // The native view only asks for mentions when its closing node matches.
    // Give earlier settled replies a local closing node without exposing tail deliverables.
    const localClosing = finalNode ?? { seq: -1 }
    const exposeMentions = probed?.size > 0 && !isTail
    const view = h(native, { ...props, fileMentions: mentions,
      ...(exposeMentions ? {
        node: finalNode ? node : { ...node, data: { ...node.data, finalNode: localClosing } },
        useTurnData: key => {
          const data = useTurnData(key)
          return key === 'turn-tail' ? { ...data, closing: { finalNode: localClosing } } : data
        },
      } : {}),
    })
    return h(MarkdownDelegateProvider, {
      ...delegate,
      openFile: (path, options) => {
        const file = previewFile(path)
        if (file) {
          if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(file)) return
          return openConversationPreview(file)
        }
        const htmlPath = typeof normalizeLocalHtmlPath === 'function' ? normalizeLocalHtmlPath(path) : null
        if (htmlPath && typeof maybeOpenLocalHtmlExternally === 'function'
          && maybeOpenLocalHtmlExternally({ path: resolvePath(htmlPath), host, sessionId })) return
        return (delegate.openFile ?? openFile)?.(path, options)
      },
      getTriggerProps: target => {
        const file = target.path && previewFile(target.path)
        if (file) return trigger(file)
        const existing = delegate.getTriggerProps?.(target)
        if (existing) return existing
        const { kind, path, ...value } = target
        return mediaMenuTrigger(() => ({ kind, value: {
          ...value, sessionId, ...(path === undefined ? {} : { path: resolvePath(path) }),
        } }))
      },
    }, view)
  }

  function registerMediaMenus(ctx) {
    const failureLabel = () => kodeT('无法加载此文件，请检查文件路径和格式。')
    function actions(file, { open, addReference, native = false } = {}) {
      const { kind, path, sessionId, host } = file
      const label = failureLabel()
      const reference = addReference ? () => addReference(file)
        : !file.node && !file.shared ? nativeMediaReferenceAction(ctx, file) : undefined
      const items = [
        { id: 'openPreview', label: kodeT('在侧边栏打开'), run: open ?? (() => openConversationPreview(file)) },
        { id: 'openFloating', label: kodeT('在浮窗中打开'), run: () => showFloatingPreview({ ...file, addReference }) },
        { id: 'download', label: kind === 'directory' ? kodeT('下载 ZIP') : kodeT('下载原文件'), run: () => downloadWorkspaceFile(file) },
      ]
      if (reference) items.push({ id: 'addToChat', label: kodeT('添加到对话'), run: reference })
      if (!native || !['file', 'directory'].includes(kind) || /^~[\\/]/.test(path)) {
        items.push({
          id: 'copyPath', label: kind === 'directory' ? kodeT('复制文件夹路径') : kind === 'file' ? kodeT('复制文件路径') : kodeT('复制路径'),
          run: async () => {
            const info = await probeMediaReference(file)
            return navigator.clipboard.writeText(info?.absolutePath ?? path)
          },
        })
      }
      const fileActions = ctx.get('fileActions')
      if (kind === 'image' && !native && fileActions) {
        const source = conversationMediaSource(file)
        const url = transport?.path(source, host) ?? source
        items.push({ id: 'copyImage', label: kodeT('复制图片'), run: () => fileActions.copyImage({
          url: new URL(url, document.baseURI).href, name: path.split(/[\\/]/).at(-1),
        }) })
      }
      const desktop = host === 'local' && !file.node && window.kodeDesktop
      const target = { sessionId: String(sessionId), path }
      if (desktop?.revealPath && (!native || !window.dshDesktop?.fileActions || kind === 'video')) {
        items.push({ id: 'reveal', label: kodeT('显示文件位置'), run: () => desktop.revealPath(target) })
      }
      if (kind === 'directory' && desktop?.openPath) {
        items.push({ id: 'openFolder', label: kodeT('打开文件夹'), run: () => desktop.openPath(target) })
      }
      if (kind !== 'directory' && desktop?.saveFileAs && (!native || !window.dshDesktop?.fileActions || kind === 'video')) {
        items.push({ id: 'saveOriginal', label: kodeT('另存为'), run: () => desktop.saveFileAs(target) })
      }
      return items.map(item => ({ failureLabel: label, ...item }))
    }

    async function copyContent(file, signal) {
      if (file.kind !== 'file') return []
      const info = await probeMediaReference(file)
      signal.throwIfAborted()
      const limit = 1024 * 1024
      if (info?.kind !== 'file' || info.size > limit) return []
      return [{
        id: 'copyContent', label: kodeT('复制文件内容'), failureLabel: failureLabel(),
        run: async () => navigator.clipboard.writeText(await readWorkspaceText(file, AbortSignal.timeout(5000), limit)),
      }]
    }

    ctx.effect(() => ctx.contextMenus.register({
      id: 'kode.remote-media', target: 'kode.remote-media', order: 100,
      resolve: async ({ file, open, addReference }, signal) => [
        ...actions(file, { open, addReference }), ...await copyContent(file, signal),
      ],
    }), 'kode-remote-media-menu')
    for (const kind of ['file', 'directory', 'image', 'video']) {
      ctx.effect(() => ctx.contextMenus.register({
        id: 'kode.media.' + kind, target: kind, order: 310,
        resolve: async ({ path, sessionId }, signal) => {
          if (!path || !sessionId) return []
          const file = { path, sessionId, host: transport?.current ?? 'local', kind }
          return [...actions(file, { native: true }), ...await copyContent(file, signal)]
        },
      }), 'kode-media-menu-' + kind)
    }
  }

  function nativeMediaReferenceAction(ctx, file) {
    const binding = ctx?.sessions?.binding?.(file.sessionId)
    const input = binding && ctx.get('conversation')?.input.for(binding.ctx)
    const mention = mediaMention(file)
    if (!mention || !input?.canInsertReferences()) return undefined
    return () => {
      if (ctx.sessions.binding(file.sessionId) !== binding || !input.canInsertReferences() ||
          !input.addReferences([{ source: 'reference', ref: mention, label: file.path,
            appearance: file.kind === 'directory' ? 'folder' : 'file', clipboardText: mention }])) {
        throw new Error(kodeT('无法加载此文件，请检查文件路径和格式。'))
      }
      requestAnimationFrame(() => { if (ctx.sessions.binding(file.sessionId) === binding) input.focus() })
    }
  }

  function downloadWorkspaceFile(file) {
    const anchor = document.createElement('a')
    const url = workspaceFileUrl(file, file.kind === 'directory' ? 'archive' : 'download')
    anchor.href = transport?.path(url, file.host ?? 'local') ?? url
    anchor.download = ''
    anchor.click()
  }

  async function readWorkspaceText(file, signal, limit = 4 * 1024 * 1024) {
    const response = await fetchHost(workspaceFileUrl(file, 'download'), { signal }, file.host)
    const header = response.headers.get('content-length')
    const unavailable = () => new Error(kodeT('无法加载此文件，请检查文件路径和格式。'))
    if (!response.ok || (/^\d+$/.test(header ?? '') && Number(header) > limit)) {
      await response.body?.cancel().catch(() => {})
      throw unavailable()
    }
    const reader = response.body?.getReader()
    if (!reader) return ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let text = '', bytes = 0
    try {
      for (;;) {
        signal?.throwIfAborted()
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > limit) throw unavailable()
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
      if (text.includes('\0')) throw unavailable()
      return text
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally {
      reader.releaseLock()
    }
  }

  function mediaMention(file) {
    const normalized = /^[A-Za-z]:[\\/]|^\\\\/.test(file.path) ? file.path.replace(/\\/g, '/') : file.path
    const path = file.kind === 'directory' ? normalized.replace(/\/+$/, '') + '/' : normalized
    if (/[\x00-\x1f\x7f-\x9f"]/u.test(path)) return null
    return file.kind === 'directory' || /\s/.test(path) ? '@"' + path + '"' : '@' + path
  }

  function appendMediaReference(draft, file) {
    const mention = mediaMention(file)
    return mention ? draft + (draft && !/\s$/.test(draft) ? ' ' : '') + mention + ' ' : draft
  }
