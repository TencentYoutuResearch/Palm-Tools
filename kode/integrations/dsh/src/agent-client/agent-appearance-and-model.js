  function AvatarChoices({ profile, host, sessionId, bot, onChoose, onGenerated, onCancel, canApply = true, showReadingMask = true }) {
    const library = useAvatarLibrary(), avatars = library.loaded ? library.avatars : null
    const [error, setError] = useState(''), [busy, setBusy] = useState(false), [background, setBackground] = useBackgroundPreference()
    const [selectedId, setSelectedId] = useState(profile.avatar?.id ?? null), [display, setDisplay] = useState(background)
    const [hoveredId, setHoveredId] = useState(null), [focusedId, setFocusedId] = useState(null)
    const [renaming, setRenaming] = useState(false), [nameDraft, setNameDraft] = useState('')
    const [clip, setClip] = useState(null), [failedVideo, setFailedVideo] = useState(null), picker = useRef(null)
    useEffect(() => { void loadAvatars(true) }, [])
    useEffect(() => { setDisplay(background) }, [background])
    useEffect(() => () => { if (clip) URL.revokeObjectURL(clip.url) }, [clip])
    const apply = async () => {
      if (busy || clipFailed) return
      setBusy(true); setError('')
      try {
        if (clip && selected) {
          const response = await fetchHost(`/api/kode/avatars/background?avatar=${encodeURIComponent(selected.id)}`, {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'video/mp4' }, body: clip.file,
          }, 'local')
          if (!response.ok) throw new Error((await parseHostJson(response)).error ?? '无法保存背景视频。')
          await loadAvatars(true)
          setClip(null)
        }
        await onChoose(selected?.id ?? selectedId)
        setBackground(display)
      } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    const generate = async backgroundOnly => { setBusy(true); setError(''); try { await stageAvatarPrompt(sessionId, host, backgroundOnly, selected?.id ?? selectedId, bot); onGenerated?.() } catch (error) { setError(error.message) } finally { setBusy(false) } }
    const local = (host ?? transport?.current ?? 'local') === 'local' && (transport?.current ?? 'local') === 'local'
    const selected = typeof findAvatarArtwork === 'function' ? findAvatarArtwork(avatars, selectedId) : avatars?.find(row => row.id === selectedId || row.aliases?.includes(selectedId)), previewProfile = { ...profile, avatar: selected ?? (selectedId === profile.avatar?.id ? profile.avatar : null) }
    const still = localArtworkUrl(selected?.background)
    const video = clip?.url ?? localArtworkUrl(selected?.backgroundVideo)
    const mode = display === 'motion' && !video ? 'still' : display
    const clipFailed = Boolean(clip && failedVideo === clip.url)
    const previewVideo = mode !== 'off' && video && (mode === 'motion' || !still) && failedVideo !== video
    const previewStill = mode !== 'off' && still
    const select = id => {
      if (selectedId !== id) { setClip(null); setFailedVideo(null) }
      setSelectedId(id); setRenaming(false); setError('')
    }
    const selectClip = event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (!file || !selected) return
      if (!/\.mp4$/i.test(file.name) || file.size === 0 || file.size > 100 * 1024 * 1024) {
        setError('请选择 100 MB 以内的 MP4 视频。')
        return
      }
      setClip({ file, url: URL.createObjectURL(file) }); setFailedVideo(null); setDisplay('motion'); setError('')
    }
    const reportClipFailure = () => {
      setFailedVideo(video)
      setError('背景视频无法播放，请使用 H.264 编码的 MP4。')
    }
    const renameSelected = async event => {
      event.preventDefault(); if (busy || !selected) return
      setBusy(true); setError('')
      try {
        const response = await fetchHost('/api/kode/avatars/rename', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ avatarId: selected.id, name: nameDraft }) }, 'local')
        const value = await parseHostJson(response); if (!response.ok) throw new Error(value.error ?? '重命名失败，请重试。')
        setSelectedId(value.id); setRenaming(false); await loadAvatars(true); await refreshWorkspaceDirectory()
        for (const entry of stores.values()) void entry.load()
      } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    return h('div', { className: 'kode-avatar-editor' },
      h('div', { className: 'kode-avatar-content' },
        h('div', { className: 'kode-avatar-preview-identity' }, h(AgentAvatar, { profile: previewProfile, host, size: 48, preview: true }), renaming ? h('form', { className: 'kode-avatar-rename', onSubmit: event => void renameSelected(event) }, h('input', { autoFocus: true, required: true, maxLength: 80, 'aria-label': '头像名称', value: nameDraft, disabled: busy, onChange: event => setNameDraft(event.target.value), onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(false) } } }), h(Button, { type: 'submit', size: 'sm', variant: 'outline', disabled: busy || !nameDraft.trim() }, '保存'), h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: busy, onClick: () => setRenaming(false) }, '取消')) : h('span', { className: 'kode-avatar-preview-name' }, h('span', null, selected?.name ?? '默认图标'), selected && !selected.readOnly && library.canRename && (typeof KodeIconButton === 'function' ? h(KodeIconButton, { icon: IconEditOutlineRegular, label: '重命名头像', size: 'xs', className: 'kode-avatar-name-edit', disabled: busy, onClick: () => { setNameDraft(selected.name); setRenaming(true) } }) : h('button', { type: 'button', className: 'kode-avatar-name-edit', 'aria-label': '重命名头像', title: '重命名头像文件夹', disabled: busy, onClick: () => { setNameDraft(selected.name); setRenaming(true) } }, h(IconEditOutlineRegular, { size: 14 }))))),
        h('div', { className: 'kode-avatar-preview', role: 'img', 'aria-label': `${selected?.name ?? '默认图标'}的背景预览`, 'data-has-background': Boolean(previewVideo || previewStill) },
          previewVideo ? h(BackgroundVideo, { key: video, src: video, poster: still, animate: mode === 'motion', onFailure: reportClipFailure })
            : previewStill ? h('img', { src: still, alt: '', 'aria-hidden': true })
              : h('span', null, mode === 'off' ? '背景显示已关闭' : '此头像暂无配套背景')),
        h('div', { className: 'kode-background-controls' },
          typeof KodeSegmentedChoice === 'function'
            ? h(KodeSegmentedChoice, {
              id: 'kode-avatar-bg-mode',
              label: '背景显示模式',
              size: 'sm',
              className: 'kode-background-mode-seg',
              value: mode,
              disabled: busy,
              options: [
                { value: 'off', label: '关闭' },
                { value: 'still', label: '静态' },
                { value: 'motion', label: '动态', disabled: !video },
              ],
              onChange: setDisplay,
            })
            : h('div', { className: 'kode-background-mode', role: 'group', 'aria-label': '背景显示模式' },
              ...[['off', '关闭'], ['still', '静态'], ['motion', '动态']].map(([id, label]) =>
                h('button', { key: id, type: 'button', 'aria-pressed': mode === id, disabled: busy || (id === 'motion' && !video), onClick: () => setDisplay(id) }, label))),
          selected && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: busy, onClick: () => picker.current?.click(), title: 'H.264 MP4，最大 100 MB' }, video ? '替换视频' : '导入视频'),
          h('input', { ref: picker, type: 'file', hidden: true, accept: 'video/mp4,.mp4', onChange: selectClip })),
        showReadingMask && typeof ReadingMaskControl === 'function' && h(ReadingMaskControl, { backgroundMode: mode, disabled: busy, compact: true }),
        clip && h('p', { className: 'kode-config-note kode-background-filename', title: clip.file.name }, clip.file.name),
        h('div', { className: 'kode-avatar-grid', 'aria-label': '会话头像' },
          h('button', { type: 'button', className: 'kode-avatar-choice', 'aria-pressed': !selectedId, disabled: busy, onClick: () => select(null) }, h(AgentAvatar, { profile: { ...profile, avatar: null }, host, size: 36 }), h('span', { className: 'kode-avatar-caption' }, '默认图标')),
          ...(avatars ?? []).map(avatar => h('button', {
            type: 'button',
            key: avatar.id,
            className: 'kode-avatar-choice',
            'aria-pressed': selected?.id === avatar.id,
            disabled: busy,
            title: avatar.name,
            onMouseEnter: () => setHoveredId(avatar.id),
            onMouseLeave: () => setHoveredId(prev => prev === avatar.id ? null : prev),
            onFocus: () => setFocusedId(avatar.id),
            onBlur: () => setFocusedId(prev => prev === avatar.id ? null : prev),
            onClick: () => select(avatar.id),
          }, h(AgentAvatar, { profile: { ...profile, avatar }, host, size: 36, preview: Boolean(selected?.id === avatar.id || hoveredId === avatar.id || focusedId === avatar.id) }), h('span', { className: 'kode-avatar-caption' }, h('span', null, avatar.name), (avatar.background || avatar.backgroundVideo) && h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, role: 'img', 'aria-label': '有配套背景' }, h('title', null, '有配套背景'), h('rect', { x: 1.5, y: 2, width: 13, height: 12, rx: 2 }), h('path', { d: 'm2 11 3.5-3.5L9 11l2-2 3 3M10 5.5h.01', strokeLinecap: 'round', strokeLinejoin: 'round' }))))),
          // Library still loading: hold a row of choice-sized slots inside the same grid.
          ...(!avatars && !error ? [0, 1, 2].map(index => h('span', { className: 'kode-avatar-choice kode-skeleton', key: 'pending-' + index, 'aria-hidden': true }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '36' }), h('span', { className: 'kode-avatar-caption' }, h(SkeletonBar, { width: '3em' })))) : [])),
        !avatars && !error && h(LoadingStatus, { label: '正在读取头像' }),
        h('div', { className: 'kode-avatar-actions' }, h(Button, { size: 'sm', variant: 'outline', disabled: busy || !local, onClick: () => void generate(false) }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '创建头像与背景'), selected && h(Button, { size: 'sm', variant: 'ghost', disabled: busy || !local, onClick: () => void generate(true) }, '生成背景'), h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => void loadAvatars(true) }, '刷新')),
        !local && h('p', { className: 'kode-config-note' }, '生成素材请先切换到此计算机上的会话。'),
        typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: error || library.error })
          : h(Failure, { text: error || library.error })),
      h('div', { className: 'kode-avatar-footer' }, h(Button, { variant: 'outline', disabled: busy, onClick: onCancel }, '取消'), h(Button, { variant: 'primary', disabled: busy || clipFailed || !canApply || !library.loaded || Boolean(library.error), onClick: () => void apply() }, busy ? '应用中…' : '确认应用')))
  }
  function openAvatarDialog(target) {
    window.dispatchEvent(new CustomEvent('kode-avatar-dialog', { detail: target }))
  }
  function resolvePartnerMainBot(target) {
    const host = target?.host ?? 'local'
    if (host !== 'local') return null
    const roster = typeof botsSnapshot === 'object' ? botsSnapshot?.data : undefined
    if (target?.bot?.id) {
      return roster?.bots?.find?.(row => row.id === target.bot.id) ?? target.bot
    }
    if (target?.sessionId && roster && typeof botOfSession === 'function') {
      const owner = botOfSession(roster, target.sessionId)
      if (owner && owner.main_session_id != null && String(owner.main_session_id) === String(target.sessionId)) {
        return owner
      }
    }
    return null
  }
  async function saveAvatarChoice(target, avatarId) {
    const host = target?.host ?? 'local'
    const partnerBot = resolvePartnerMainBot(target)
    if (partnerBot && typeof botsCall === 'function') {
      const nextAvatar = avatarId ?? null
      const draft = { ...partnerBot, avatar: nextAvatar }
      const fields = typeof storedBotFields === 'function' ? storedBotFields(draft) : draft
      const value = await botsCall({ action: 'upsert', bot: { ...fields, skills: partnerBot.skills ?? [] } })
      if (Array.isArray(value?.bots) && typeof publishBots === 'function') publishBots({ data: value, error: '' })
      else if (typeof refreshBots === 'function') await refreshBots()
      const mainSessionId = partnerBot.main_session_id ?? target?.sessionId
      if (mainSessionId && typeof setSessionAvatarHint === 'function') {
        setSessionAvatarHint(host, mainSessionId, nextAvatar, { partnerMain: true, botId: partnerBot.id, source: 'user-save' })
      }
      if (nextAvatar == null && mainSessionId && typeof projectCall === 'function') {
        await projectCall({ action: 'host-operation', id: host, operation: 'session-avatar', args: { sessionId: mainSessionId, avatarId: null } }).catch(() => {})
      }
      let mainStore
      if (mainSessionId && typeof directory === 'function') {
        mainStore = directory(mainSessionId, host)
        await mainStore.load(true)
      }
      if (typeof refreshWorkspaceDirectory === 'function') await refreshWorkspaceDirectory()
      if (typeof stores !== 'undefined') for (const entry of stores.values()) if (entry !== mainStore) void entry.load()
      return
    }
    if (target.sessionId) {
      await projectCall({ action: 'host-operation', id: host, operation: 'session-avatar', args: { sessionId: target.sessionId, avatarId } })
      if (avatarId && typeof setSessionAvatarHint === 'function') setSessionAvatarHint(host, target.sessionId, avatarId, { source: 'user-save' })
      else if (!avatarId && typeof clearSessionAvatarHint === 'function') clearSessionAvatarHint(host, target.sessionId)
    }
    else await call({ action: 'agent-avatar', profileId: target.profile.id, avatarId }, undefined, false, host)
    await refreshWorkspaceDirectory()
    for (const entry of stores.values()) void entry.load()
  }
  function AvatarDialog() {
    const [target, setTarget] = useState(null)
    useEffect(() => { const show = event => setTarget(event.detail); window.addEventListener('kode-avatar-dialog', show); return () => window.removeEventListener('kode-avatar-dialog', show) }, [])
    const close = () => setTarget(null)
    const host = target?.host ?? 'local'
    const title = target?.ruleMode
      ? (target.title ?? '选择规则头像与背景')
      : target?.title ?? (target?.sessionId ? '会话头像与背景' : `${target?.profile?.name ?? 'Agent'} 默认外观`)
    const profile = target?.ruleMode
      ? (target.profile ?? { type: 'dsh', name: '规则头像', avatar: target.avatarId ? { id: target.avatarId } : null })
      : target?.profile
    const key = target?.ruleMode
      ? `rule:${target.ruleId ?? ''}:${target.avatarId ?? ''}`
      : target?.bot?.id
        ? `bot:${target.bot.id}:${target.sessionId ?? ''}`
        : `${host}:${target?.sessionId ?? target?.profile?.id ?? ''}`
    return h(Modal, { open: Boolean(target), title, className: 'kode-avatar-dialog', closeLabel: '关闭', onClose: close }, target && h(AvatarChoices, {
      key,
      profile,
      sessionId: target.ruleMode ? undefined : target.sessionId,
      bot: target.ruleMode ? undefined : target.bot,
      host,
      onChoose: async avatarId => {
        if (target.ruleMode) await target.onPick?.(avatarId)
        else await saveAvatarChoice(target, avatarId)
        close()
      },
      onCancel: close,
      onGenerated: close,
    }))
  }
  function EditableAgentAvatar({ profile, host }) {
    return h('span', { className: 'kode-editable-avatar' }, h(AgentAvatar, { profile, host, size: 24 }), h('span', { className: 'kode-avatar-edit-mark', 'aria-hidden': true }, h(IconEditOutlineRegular, { size: 8 })))
  }
  // The editor's own frame, inert, while the session's profile loads; its choices need that profile to start from.
  function AvatarChoicesPlaceholder() {
    return h(React.Fragment, null,
      h('div', { className: 'kode-personalization-session', 'aria-hidden': true }, h('span', { className: 'kode-personalization-session-label' }, '当前会话'), h('strong', null, h(SkeletonBar, { width: '8em' }))),
      h('div', { className: 'kode-avatar-editor kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: '正在读取当前会话的头像' }),
        h('div', { className: 'kode-avatar-content', 'aria-hidden': true },
          h('div', { className: 'kode-avatar-preview-identity' }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '48' }), h('strong', null, h(SkeletonBar, { width: '6em' }))),
          h('div', { className: 'kode-avatar-preview', 'data-has-background': false }, h('span', null, '\u00a0')),
          h('div', { className: 'kode-background-controls' }, h('div', { className: 'kode-background-mode' }, ...['关闭', '静态', '动态'].map(label => h('button', { key: label, type: 'button', disabled: true, tabIndex: -1 }, label)))),
          h('div', { className: 'kode-avatar-grid' }, ...[0, 1, 2, 3].map(index => h('span', { className: 'kode-avatar-choice', key: index }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '36' }), h('span', { className: 'kode-avatar-caption' }, h(SkeletonBar, { width: '3em' }))))),
          h('div', { className: 'kode-avatar-actions' }, h(Button, { variant: 'outline', disabled: true, tabIndex: -1 }, '创建头像与背景'), h(Button, { variant: 'ghost', disabled: true, tabIndex: -1 }, '刷新'))),
        h('div', { className: 'kode-avatar-footer', 'aria-hidden': true }, h(Button, { variant: 'outline', disabled: true, tabIndex: -1 }, '取消'), h(Button, { variant: 'primary', disabled: true, tabIndex: -1 }, '确认应用'))))
  }
  function PersonalizationSettings({ sessions, close }) {
    const directoryState = useWorkspaceDirectory()
    const list = sessions?.list
    const listKey = typeof cordisKey === 'function'
      ? cordisKey(list)
      : (typeof Symbol === 'function' && list && typeof list === 'object' ? (list[Symbol.for('cordis.original')] ?? list) : list)
    const listRef = typeof useRef === 'function' ? useRef(list) : { current: list }
    listRef.current = list
    const currentCacheRef = typeof useRef === 'function' ? useRef(null) : { current: null }
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribeList = stabilize(
      listener => (listKey && listRef.current?.subscribe ? listRef.current.subscribe(listener) : () => {}),
      [listKey],
    )
    const getCurrentSnapshot = stabilize(() => {
      const byId = listRef.current?.getSnapshot?.()?.byId
      const row = byId && typeof byId === 'object'
        ? Object.values(byId).find(item => (item?.retainedBy?.mainView ?? 0) > 0)
        : undefined
      if (!row) {
        currentCacheRef.current = null
        return null
      }
      const nextId = row.id
      const nextTitle = row.title ?? row.displayTitle ?? ''
      const prev = currentCacheRef.current
      if (prev && prev.id === nextId && prev.title === nextTitle) return prev
      const next = { id: nextId, title: nextTitle }
      currentCacheRef.current = next
      return next
    }, [listKey])
    const current = useSyncExternalStore(subscribeList, getCurrentSnapshot), host = directoryState.current
    const row = directoryState.hosts.find(row => row.id === host)?.sessions?.find(row => row.id === current?.id)
    const store = directory(current?.id, host), state = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const profile = row?.agent ?? state.data?.currentProfile
    const [background, setBackground] = useBackgroundPreference()
    const [revision, setRevision] = useState(0), [notice, setNotice] = useState('')
    useEffect(() => { if (current?.id) void store.load() }, [store, current?.id])
    const target = { sessionId: current?.id, host, profile }
    return h('section', { className: 'kode-agent-settings kode-personalization', 'aria-label': '个性化' },
      h('div', { className: 'kode-background-pref-row' },
        h('span', { className: 'kode-background-pref-copy' },
          h('strong', null, '会话背景展示偏好'),
          h('span', { className: 'kode-config-note' }, '全局控制会话配套背景图与动态视频的展示方式。')),
        typeof KodeSegmentedChoice === 'function'
          ? h(KodeSegmentedChoice, {
            id: 'kode-personalization-bg-mode',
            label: '会话背景展示偏好',
            size: 'sm',
            className: 'kode-background-mode-seg',
            value: background,
            options: [
              { value: 'off', label: '关闭' },
              { value: 'still', label: '静态' },
              { value: 'motion', label: '动态' },
            ],
            onChange: setBackground,
          })
          : h('div', { className: 'kode-background-mode', role: 'group', 'aria-label': '会话背景展示偏好' },
            ...[['off', '关闭'], ['still', '静态'], ['motion', '动态']].map(([id, label]) =>
              h('button', { key: id, type: 'button', 'aria-pressed': background === id, onClick: () => setBackground(id) }, label)))),
      typeof ReadingMaskControl === 'function' && h(ReadingMaskControl, { backgroundMode: background }),
      !current && h('p', { className: 'kode-config-note' }, '打开会话后即可为当前会话单独覆盖头像与背景。'),
      profile && h('div', { className: 'kode-personalization-session' },
        h('span', { className: 'kode-personalization-session-label' }, '当前会话'),
        h('strong', null, sessionIntentTitle(current?.title || row?.title || '未命名会话'))),
      typeof KodeInlineAlert === 'function' ? h(KodeInlineAlert, { tone: 'error', text: state.error }) : h(Failure, { text: state.error }),
      notice && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'success', text: notice })
        : h('p', { className: 'kode-config-note', role: 'status' }, notice)),
      current && !profile && !state.error && h(AvatarChoicesPlaceholder),
      (!current || profile) && h(AvatarChoices, { key: `${current?.id}:${revision}`, profile: profile ?? { type: 'dsh', name: 'DeepSeek Harness' }, sessionId: current?.id, host, canApply: Boolean(current?.id && profile), showReadingMask: false, onChoose: async avatarId => { await saveAvatarChoice(target, avatarId); setNotice('已应用头像与背景') }, onCancel: () => { setRevision(value => value + 1); setNotice('') }, onGenerated: close }))
  }
  // In panel mode only the details card renders an identity (avatar, name, Agent, avatar/background editor);
  // the header keeps just the title and parent crumb, so a child session shows no second avatar + model chip there.
  function AgentIdentity({ sessionId, sessions, useSessionStatus, panel, dismissOverlay }) {
    const { data } = useDirectory(sessionId, sessions), status = useAvatarStatus(sessionId, useSessionStatus)
    const workspaceDirectory = useWorkspaceDirectory()
    const host = workspaceDirectory.current
    const dirSessions = workspaceDirectory.hosts.find(item => item.id === host)?.sessions
    const currentSession = dirSessions?.find(row => row.id === sessionId)
    const roster = useBotsData(), bot = host === 'local' ? botOfSession(roster, sessionId) : undefined
    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const partnerStatus = typeof useBotAvatarStatus === 'function' ? useBotAvatarStatus(bot, isPartnerMain) : undefined
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host) : null
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : [])
    const paSummary = typeof usePaSummary === 'function' ? usePaSummary() : null
    const catalogById = sessions?.list?.getSnapshot?.()?.byId
    const paSubject = host === 'local' && !isPartnerMain && typeof resolvePaSessionSubject === 'function'
      ? resolvePaSessionSubject(sessionId, {
        host,
        summary: paSummary,
        catalogById,
        row: currentSession,
        directorySessions: dirSessions,
        roster,
        treeLinks,
      })
      : null
    const isPaSession = Boolean(paSubject)
    const avatarLibrary = typeof useAvatarLibrary === 'function'
      ? useAvatarLibrary(Boolean(avatarRules?.rules?.length || paSubject?.avatar))
      : null
    const base = data?.currentProfile
    if (catalogBlank(sessions, sessionId)) return null
    const catalogRow = catalogById?.[sessionId]
    const botSession = bot && !isPartnerMain ? bot.sessions?.find(row => String(row?.id) === String(sessionId)) : undefined
    const treeLink = (treeLinks ?? []).find(row => row?.child === sessionId && row.parent && row.parent !== sessionId)
    const hint = typeof peekSessionAvatarHint === 'function'
      ? peekSessionAvatarHint(host, sessionId)
      : (typeof getSessionAvatarHint === 'function' ? getSessionAvatarHint(host, sessionId) : null)
    const earlyProfile = base ?? (currentSession?.agent
      ? currentSession.agent
      : isPaSession
        ? { id: 'pa', name: paSubject.name, type: currentSession?.agent_type ?? 'custom', ...(paSubject.avatar ? { avatar: { id: paSubject.avatar } } : {}) }
        : isPartnerMain
          ? { id: bot.agent_id, name: bot.name, type: bot.agent_type || 'custom', ...(bot.avatar ? { avatar: { id: bot.avatar } } : {}) }
          : hint?.avatarId
            ? { type: botSession?.agent_type ?? treeLink?.agent_type ?? 'custom', avatar: { id: hint.avatarId } }
            : null)
    // The card reserves the identity block while this session's profile loads; it never borrows the previous session's.
    if (!earlyProfile) return panel ? h(SessionIdentitySection, null, h('div', { className: 'kode-environment-identity kode-skeleton', 'aria-busy': true },
      h(LoadingStatus, { label: '正在读取会话身份' }),
      h('span', { className: 'kode-identity-avatar', 'aria-hidden': true }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '32' })),
      h('span', { className: 'kode-identity-lines', 'aria-hidden': true },
        h('span', { className: 'kode-identity-name' }, h('strong', null, h(SkeletonBar, { width: '7em' }))),
        h('span', { className: 'kode-identity-type' }, h(SkeletonBar, { width: '4em' }))),
      h(HandoffAction, { sessionId, sessions, panel: true, dismissOverlay }))) : null
    const rawSessionAvatar = currentSession?.agent?.avatar ?? earlyProfile.avatar
    const explicitAvatar = currentSession?.agent?.avatar?.id ? currentSession.agent.avatar : earlyProfile.avatar?.id ? earlyProfile.avatar : null
    const resolvedModel = data?.selection?.model ?? currentSession?.model ?? botSession?.model ?? treeLink?.model ?? earlyProfile.defaultModel
    let resolvedAvatar
    if (isPaSession) {
      const paProfile = typeof botProfile === 'function' ? botProfile(paSubject) : null
      resolvedAvatar = paProfile?.avatar
        ?? (paSubject.avatar
          ? (typeof avatarObjectForId === 'function' ? avatarObjectForId(avatarLibrary?.avatars, paSubject.avatar) : { id: paSubject.avatar })
          : null)
    } else if (typeof resolveSessionAvatarId === 'function') {
      const avatarId = resolveSessionAvatarId({
        sessionId,
        host,
        row: currentSession,
        data,
        bot,
        pa: paSubject,
        roster,
        treeLinks,
        avatarRules: avatarRules?.rules,
        avatars: avatarLibrary?.avatars,
        hint,
      })
      if (avatarId) {
        resolvedAvatar = isPartnerMain && bot?.avatar === avatarId
          ? { id: avatarId }
          : (explicitAvatar?.id === avatarId ? explicitAvatar : (typeof avatarObjectForId === 'function' ? avatarObjectForId(avatarLibrary?.avatars, avatarId) : { id: avatarId }))
      } else {
        resolvedAvatar = rawSessionAvatar
      }
    } else {
      const ruleProfile = !isPartnerMain && typeof resolveProfileWithAvatarRules === 'function'
        ? resolveProfileWithAvatarRules({
          profile: earlyProfile,
          agentId: earlyProfile.id ?? currentSession?.agent?.id ?? botSession?.agent_id ?? earlyProfile.name,
          agentType: earlyProfile.type ?? currentSession?.agent?.type ?? botSession?.agent_type,
          model: resolvedModel,
          rules: avatarRules?.rules,
          avatars: avatarLibrary?.avatars,
          explicitAvatar,
        })
        : null
      const sessionAvatar = ruleProfile?.avatar ?? rawSessionAvatar
      resolvedAvatar = isPartnerMain && bot.avatar ? { id: bot.avatar } : sessionAvatar
    }
    const sessionTitle = !isPartnerMain && !isPaSession
      ? [currentSession?.title, catalogRow?.title, catalogRow?.displayTitle, botSession?.title, treeLink?.title].find(value => typeof value === 'string' && value.trim())?.trim()
      : undefined
    const resolvedName = isPaSession
      ? (paSubject.name ?? earlyProfile.name)
      : isPartnerMain
        ? (bot.name ?? earlyProfile.name)
        : (sessionTitle || earlyProfile.name)
    const profile = {
      ...earlyProfile,
      name: resolvedName,
      avatar: resolvedAvatar,
    }
    const type = base
      ? (data?.types?.[profile.type]?.name ?? profile.type)
      : ((typeof panelAgentNames === 'object' ? panelAgentNames?.[profile.type] : undefined) ?? (profile.type && profile.type !== 'custom' ? profile.type : undefined))
    const openPartnerSettings = () => {
      dismissOverlay?.()
      if (bot) void openBotSettings(bot, 'identity')
    }
    const choose = () => {
      dismissOverlay?.()
      if (isPaSession) {
        if (!paSubject.privateChat && typeof openBotSettings === 'function') {
          void openBotSettings(paSubject, 'identity')
        } else if (typeof openPaPage === 'function') {
          openPaPage()
        }
        return
      }
      if (isPartnerMain) {
        const partnerAvatar = typeof botProfile === 'function' ? botProfile(bot).avatar : (bot.avatar ? { id: bot.avatar } : null)
        openAvatarDialog({ sessionId, host, profile: { ...profile, avatar: partnerAvatar }, bot })
      } else {
        openAvatarDialog({ sessionId, host, profile })
      }
    }
    const ownRunning = status === 'running' || (status === undefined && currentSession?.running === true)
    const liveStatuses = typeof avatarContext === 'object' ? avatarContext?.get?.('uiSession')?.sessionStatus?.getSnapshot?.() : undefined
    const delegatingFromTree = typeof sessionHasWorkingDescendant === 'function' && sessionHasWorkingDescendant(sessionId, liveStatuses, catalogById, treeLinks, dirSessions)
    const avatarStatus = (status === 'awaiting' || (isPartnerMain && partnerStatus === 'awaiting'))
      ? 'awaiting'
      : (ownRunning || (isPartnerMain && partnerStatus === 'running'))
        ? 'running'
        : ((isPartnerMain && partnerStatus === 'delegating') || status === 'delegating' || delegatingFromTree)
          ? 'delegating'
          : ((isPartnerMain && partnerStatus === 'done') || status === 'done')
            ? 'done'
            : (status ?? (currentSession?.running ? 'running' : 'idle'))
    const avatarSize = panel ? 32 : 24
    const avatar = isPaSession && !resolvedAvatar && typeof PaAvatar === 'function'
      ? h(PaAvatar, { avatar: null, size: avatarSize, orb: true })
      : h(AgentAvatar, { profile, host, size: avatarSize, status: avatarStatus })
    if (!base && !resolvedName) {
      return panel ? h(SessionIdentitySection, null, h('div', { className: 'kode-environment-identity kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: '正在读取会话身份' }),
        h('span', { className: 'kode-identity-avatar' }, avatar),
        h('span', { className: 'kode-identity-lines', 'aria-hidden': true },
          h('span', { className: 'kode-identity-name' }, h('strong', null, h(SkeletonBar, { width: '7em' }))),
          h('span', { className: 'kode-identity-type' }, h(SkeletonBar, { width: '4em' }))),
        h(HandoffAction, { sessionId, sessions, panel: true, dismissOverlay }))) : null
    }
    if (panel) {
      // Two lines beside a 32px avatar: the name with its edit pencil right after it, then the Agent type.
      // Partner cards also expose an explicit ⚙ 设置 capsule on the identity header bar.
      const partnerSettingsLabel = bot ? kodeT('打开伙伴 {name} 设置', { name: bot.name }) : undefined
      const editLabel = kodeT('设置 {name} 的头像与背景', { name: profile.name })
      return h(SessionIdentitySection, null, h('div', { className: 'kode-environment-identity' },
        h('span', { className: 'kode-identity-avatar' }, avatar),
        h('span', { className: 'kode-identity-lines' },
          h('span', { className: 'kode-identity-name' },
            h('strong', { title: profile.name }, sessionTitle ? sessionIntentTitle(sessionTitle) : profile.name),
            h(Tooltip, { label: '头像与背景', side: 'bottom', delayMs: 350, portal: true },
              h('button', { type: 'button', className: 'kode-identity-edit', 'aria-label': editLabel, onClick: choose }, h(IconEditOutlineRegular, { size: 14, 'aria-hidden': true })))),
          h('span', { className: 'kode-identity-type', title: type }, type)),
        bot
          ? h('span', { className: 'kode-identity-actions' },
            h(Button, { className: 'kode-identity-settings-btn', variant: 'ghost', size: 'sm', 'aria-label': partnerSettingsLabel, title: '伙伴设置', onClick: openPartnerSettings },
              h(IconSettingsOutlineRegular, { size: 14, 'aria-hidden': true }), h('span', null, '设置')),
            h(HandoffAction, { sessionId, sessions, panel: true, dismissOverlay }))
          : h(HandoffAction, { sessionId, sessions, panel: true, dismissOverlay })))
    }
    return h('span', { className: 'kode-agent-identity', title: isPartnerMain ? `${bot.name} · 伙伴（${base?.name ?? currentSession?.agent?.name ?? type ?? bot.agent_type ?? 'Agent'}）` : `${profile.name}${type ? ` · ${type}` : ''}` },
      h('button', { type: 'button', className: 'kode-session-avatar-button', 'aria-label': '设置会话头像与背景', onClick: choose }, avatar), h('span', null, sessionTitle ? sessionIntentTitle(sessionTitle) : profile.name))
  }
  // DSH only offers rows inside 环境, but identity belongs to the session, not its environment.
  // Lift it into a sibling just before that section of this panel instance; stay inline in hosts of another shape.
  function SessionIdentitySection({ children }) {
    const anchor = useRef(null), [seat, setSeat] = useState(null), useSeatEffect = React.useLayoutEffect ?? useEffect
    useSeatEffect(() => {
      const environment = anchor.current?.closest?.('[data-session-panel-section=environment]')
      if (!environment?.parentElement?.matches?.('[data-session-panel]')) return
      const node = environment.ownerDocument.createElement('section')
      node.className = 'kode-session-identity'
      node.setAttribute('aria-label', '会话 Agent')
      node.setAttribute('data-kode-session-identity', '')
      environment.before(node)
      setSeat(node)
      return () => { node.remove(); setSeat(null) }
    }, [])
    return h(React.Fragment, null, h('span', { ref: anchor, hidden: true }), seat ? createPortal(children, seat) : children)
  }
  function resolveChildParentSession({ sessionId, host, bot, isPartnerMain, links, workspaceDirectory, catalogById, roster, paSummary, avatarRules, avatars }) {
    if (!sessionId || (host && host !== 'local') || isPartnerMain) return null // a partner main never has a parent, even with a stale tree link
    const treeLink = (links ?? []).find(row => row?.child === sessionId && row.parent && row.parent !== sessionId)
    let parentId = treeLink?.parent
    if (!parentId && bot && !isPartnerMain && bot.main_session_id && String(bot.main_session_id) !== String(sessionId)) {
      parentId = bot.main_session_id
    }
    if (!parentId) return null
    const parentBot = typeof botOfSession === 'function'
      ? botOfSession(roster, parentId)
      : (bot && String(bot.main_session_id) === String(parentId) ? bot : undefined)
    const parentIsPartnerMain = Boolean(parentBot && parentBot.main_session_id != null && String(parentBot.main_session_id) === String(parentId))
    const localHost = host ?? workspaceDirectory?.current ?? 'local'
    const localSessions = workspaceDirectory?.hosts?.find(item => item.id === localHost)?.sessions
    const parentDirRow = localSessions?.find(row => String(row.id) === String(parentId))
    const parentCatalogRow = catalogById?.[parentId]
    const parentBotSession = parentBot?.sessions?.find(row => String(row?.id) === String(parentId))
    const parentPa = !parentIsPartnerMain && localHost === 'local' && typeof resolvePaSessionSubject === 'function'
      ? resolvePaSessionSubject(parentId, {
        host: localHost,
        ...(paSummary ? { summary: paSummary } : {}),
        catalogById,
        row: parentDirRow,
        directorySessions: localSessions,
        roster,
        treeLinks: links,
      })
      : null
    const parentName = parentPa && typeof parentPa.name === 'string' && parentPa.name.trim()
      ? parentPa.name.trim()
      : parentIsPartnerMain && typeof parentBot?.name === 'string' && parentBot.name.trim()
      ? parentBot.name.trim()
      : ([
        parentCatalogRow?.title,
        parentCatalogRow?.displayTitle,
        parentCatalogRow?.projections?.values?.title,
        parentDirRow?.title,
        parentBotSession?.title,
      ].find(value => typeof value === 'string' && value.trim())?.trim() || '未命名会话')
    let profile
    if (parentPa) {
      profile = typeof botProfile === 'function'
        ? { ...botProfile(parentPa), name: parentName }
        : { type: 'custom', name: parentName, ...(parentPa.avatar ? { avatar: { id: parentPa.avatar } } : {}) }
    } else if (parentIsPartnerMain) {
      profile = parentBot.avatar
        ? { type: parentBot.agent_type || 'custom', name: parentName, avatar: { id: parentBot.avatar } }
        : (typeof botProfile === 'function' ? botProfile(parentBot) : { type: parentBot.agent_type || 'custom', name: parentName })
    } else {
      const explicitAvatar = parentDirRow?.agent?.avatar?.id
        ? parentDirRow.agent.avatar
        : (typeof parentCatalogRow?.agent === 'object' && parentCatalogRow.agent?.avatar?.id ? parentCatalogRow.agent.avatar : null)
      const agentName = parentDirRow?.agent?.name
        ?? (typeof parentCatalogRow?.agent === 'string' ? parentCatalogRow.agent : parentCatalogRow?.agent?.name)
        ?? parentBotSession?.agent
      const agentId = parentDirRow?.agent?.id
        ?? parentCatalogRow?.agent_id
        ?? (typeof parentCatalogRow?.agent === 'object' ? parentCatalogRow.agent?.id : undefined)
        ?? parentBotSession?.agent_id
      const agentType = parentDirRow?.agent?.type
        ?? parentCatalogRow?.agent_type
        ?? (typeof parentCatalogRow?.agent === 'object' ? parentCatalogRow.agent?.type : undefined)
        ?? parentBotSession?.agent_type
      const model = parentDirRow?.model ?? parentCatalogRow?.model ?? parentBotSession?.model
      const agentInfo = typeof panelAgentProfile === 'function'
        ? panelAgentProfile({ agent: agentName, agent_id: agentId, agent_type: agentType }, { directoryRow: parentDirRow, agents: roster?.agents })
        : { type: agentType ?? null, name: agentName ?? 'Agent', profile: { ...(explicitAvatar ? { avatar: explicitAvatar } : {}), type: agentType || 'custom' } }
      profile = typeof resolveProfileWithAvatarRules === 'function'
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
    }
    return {
      id: parentId,
      name: parentName,
      isPartnerMain: Boolean(parentIsPartnerMain || parentPa),
      bot: parentPa ?? (parentIsPartnerMain ? parentBot : null),
      profile,
    }
  }
  function HeaderChildParentLineage({ native, sessions, sessionId, lineageSessionId, openTitle, useSessions, useSession, ...props }) {
    const workspaceDirectory = useWorkspaceDirectory()
    const host = workspaceDirectory.current ?? 'local'
    const roster = useBotsData()
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : [])
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host) : null
    const paSummary = typeof usePaSummary === 'function' ? usePaSummary() : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length || paSummary?.config?.avatar || paSummary?.state?.avatar || paSummary?.state?.pa_state?.avatar)) : null
    const targetSessionId = lineageSessionId ?? sessionId
    const emptyLineageCatalog = HeaderChildParentLineage._emptyCatalog ??= Object.freeze({})
    const selectLineageCatalog = byId => {
      if (!byId || typeof byId !== 'object' || !targetSessionId) return emptyLineageCatalog
      const wanted = new Set()
      const parentByChild = new Map()
      for (const link of treeLinks ?? []) {
        if (link?.child && link.parent && link.parent !== link.child && !parentByChild.has(link.child)) {
          parentByChild.set(link.child, link.parent)
        }
      }
      let cursor = targetSessionId
      for (let depth = 0; cursor && !wanted.has(cursor) && depth < 24; depth++) {
        wanted.add(cursor)
        const row = byId[cursor]
        cursor = parentByChild.get(cursor) ?? row?.parentSessionId ?? row?.parentId ?? undefined
      }
      if (Array.isArray(roster?.bots)) {
        for (const candidate of roster.bots) {
          if (!candidate?.main_session_id) continue
          const owns = wanted.has(candidate.main_session_id)
            || (candidate.sessions ?? []).some(item => item?.id && wanted.has(item.id))
          if (owns) wanted.add(candidate.main_session_id)
        }
      }
      let out = null
      for (const id of wanted) {
        if (Object.hasOwn(byId, id) && byId[id] !== undefined) {
          ;(out ??= {})[id] = byId[id]
        }
      }
      return out ?? emptyLineageCatalog
    }
    const lineageRowSignature = row => {
      if (!row || typeof row !== 'object') return ''
      const agent = row.agent
      const agentSig = typeof agent === 'string'
        ? agent
        : (agent && typeof agent === 'object' ? `${agent.id ?? ''}\x1f${agent.name ?? ''}\x1f${agent.type ?? ''}\x1f${agent.avatar?.id ?? ''}` : '')
      return `${row.origin ?? ''}\x1e${row.blank === true ? 1 : 0}\x1e${row.parentSessionId ?? ''}\x1e${row.parentId ?? ''}\x1e${row.cwd ?? ''}\x1e${row.title ?? ''}\x1e${row.displayTitle ?? ''}\x1e${row.projections?.values?.title ?? row.projectionValues?.title ?? ''}\x1e${agentSig}\x1e${row.agent_id ?? ''}\x1e${row.agent_type ?? ''}\x1e${row.model ?? ''}`
    }
    const sameLineageCatalog = (left, right) => {
      if (Object.is(left, right)) return true
      if (!left || !right) return false
      const lKeys = Object.keys(left), rKeys = Object.keys(right)
      if (lKeys.length !== rKeys.length) return false
      for (let i = 0; i < lKeys.length; i++) {
        const id = lKeys[i]
        if (!Object.hasOwn(right, id)) return false
        if (left[id] !== right[id] && lineageRowSignature(left[id]) !== lineageRowSignature(right[id])) return false
      }
      return true
    }
    const catalogById = typeof useSessions === 'function'
      ? useSessions(state => selectLineageCatalog(state?.byId), sameLineageCatalog)
      : (sessions?.list?.getSnapshot?.()?.byId ?? avatarContext?.sessions?.list?.getSnapshot?.()?.byId)
    const nativeSubagentAddress = typeof useSession === 'function'
      ? useSession(session => session?.subagent?.address)
      : undefined
    const nativeNode = native
      ? (typeof useSessions === 'function' && typeof FilteredSubagentCatalog === 'function'
        ? h(FilteredSubagentCatalog, { ...props, sessionId, lineageSessionId, openTitle, useSessions, useSession, native })
        : h(native, { ...props, sessionId, lineageSessionId, openTitle, useSessions, useSession }))
      : null
    const summary = targetSessionId ? catalogById?.[targetSessionId] : undefined
    const isNativeSubagent = Boolean(
      summary?.origin === 'subagent'
      || (nativeSubagentAddress && (!targetSessionId || String(nativeSubagentAddress.childSessionId) === String(targetSessionId))),
    )
    const isCurrentSegment = openTitle === undefined && (!sessionId || !lineageSessionId || String(lineageSessionId) === String(sessionId))
    const blank = typeof catalogBlank === 'function' && sessions?.list?.getSnapshot ? catalogBlank(sessions, targetSessionId) : Boolean(summary?.blank)
    const bot = host === 'local' && typeof botOfSession === 'function' ? botOfSession(roster, targetSessionId, catalogById, treeLinks) : undefined
    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(targetSessionId))
    const parentInfo = !isNativeSubagent && isCurrentSegment && !blank
      ? resolveChildParentSession({
        sessionId: targetSessionId,
        host,
        bot,
        isPartnerMain,
        links: treeLinks,
        workspaceDirectory,
        catalogById,
        roster,
        paSummary,
        avatarRules: avatarRules?.rules,
        avatars: avatarLibrary?.avatars,
      })
      : null
    if (!parentInfo) return nativeNode
    const t = typeof kodeT === 'function' ? kodeT : (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key
    const backLabel = t('返回母会话：{name}', { name: parentInfo.name })
    const parentAvatar = parentInfo.isPartnerMain && parentInfo.bot && typeof BotAvatar !== 'undefined' && BotAvatar
      ? h(BotAvatar, { bot: parentInfo.bot, size: 16, showStatus: false })
      : h(AgentAvatar, { profile: parentInfo.profile, host: 'local', size: 16, status: 'idle' })
    const stopContextMenu = event => { event?.stopPropagation?.() }
    const parentCrumb = h('span', { className: 'kode-lineage-parent', 'data-kode-lineage-parent': '', onContextMenu: stopContextMenu },
      h('button', {
        type: 'button',
        className: 'kode-parent-crumb',
        title: backLabel,
        'aria-label': backLabel,
        onClick: () => { void avatarContext?.get?.('uiWorkspace')?.openSession?.(parentInfo.id) },
        onContextMenu: stopContextMenu,
      },
        h('span', { className: 'kode-parent-crumb-arrow', 'aria-hidden': true }, '←'),
        h('span', { className: 'kode-parent-crumb-avatar', 'aria-hidden': true }, parentAvatar),
        h('span', { className: 'kode-parent-crumb-name' }, parentInfo.isPartnerMain ? parentInfo.name : parseSessionIntentTitle(parentInfo.name).cleanTitle)),
      h('span', { className: 'kode-parent-crumb-sep', 'aria-hidden': true }, '/'))
    return nativeNode ? h(React.Fragment, null, parentCrumb, nativeNode) : parentCrumb
  }
  function SessionAvatarMenuItem({ sessionId, useMenuOpenState }) {
    const [, setOpen] = useMenuOpenState()
    return h(MenuItemButton, { icon: h(IconPersonalizationOutlineRegular, { size: 16 }), onSelect: () => { setOpen(false); window.dispatchEvent(new CustomEvent('kode-session-avatar', { detail: { sessionId } })) } }, '设置会话头像')
  }
  function SavedSessionHover({ sessionId }) {
    const data = useWorkspaceDirectory()
    const row = data.hosts.flatMap(host => (host.sessions ?? []).map(row => ({ ...row, viewId: host.id === data.current ? row.id : foreignId(host.id, row.id) }))).find(row => row.viewId === sessionId)
    return row && !(row.updatedAt > 0) ? h('span', { className: 'kode-unknown-time' }, '保存时间未知') : null
  }
  function SidebarAgentAvatar({ sessionId, useSessionStatus }) {
    const data = useWorkspaceDirectory(), status = useAvatarStatus(sessionId, useSessionStatus)
    const roster = useBotsData(), bot = data.current === 'local' ? botOfSession(roster, sessionId) : undefined
    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const partnerStatus = typeof useBotAvatarStatus === 'function' ? useBotAvatarStatus(bot, isPartnerMain) : undefined
    const hostId = data.current ?? 'local'
    const paSummary = typeof usePaSummary === 'function' ? usePaSummary() : null
    const catalogById = typeof useSessionCatalog === 'function' ? useSessionCatalog() : null
    const localSessions = data.hosts?.find(host => host.id === 'local')?.sessions
    const paSubject = hostId === 'local' && !isPartnerMain && typeof resolvePaSessionSubject === 'function'
      ? resolvePaSessionSubject(sessionId, { host: hostId, summary: paSummary, catalogById, directorySessions: localSessions, roster })
      : null
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(hostId) : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length || paSubject?.avatar)) : null
    if (paSubject) {
      const paProfile = typeof botProfile === 'function' ? botProfile(paSubject) : { type: 'custom', avatar: paSubject.avatar ? { id: paSubject.avatar } : null }
      if (!paProfile.avatar && typeof PaAvatar === 'function') {
        return h(PaAvatar, { avatar: null, size: 20, orb: true, compact: true })
      }
      return h(AgentAvatar, { profile: paProfile, host: 'local', size: 20, mediaWidth: 80, status: status ?? 'idle' })
    }
    if (isPartnerMain) {
      const resolvedStatus = status === 'awaiting' || partnerStatus === 'awaiting' ? 'awaiting'
        : status === 'running' || partnerStatus === 'running' ? 'running'
        : partnerStatus === 'delegating' || status === 'delegating' ? 'delegating'
        : status === 'done' || partnerStatus === 'done' ? 'done'
        : (status ?? 'idle')
      return h(AgentAvatar, { profile: botProfile(bot), host: 'local', size: 20, mediaWidth: 80, status: resolvedStatus })
    }
    const botSession = bot ? bot.sessions?.find(item => String(item?.id) === String(sessionId)) : undefined
    for (const host of data.hosts ?? []) {
      const row = host.sessions?.find(row => (host.id === data.current ? row.id : foreignId(host.id, row.id)) === sessionId)
      if (row?.agent) {
        const explicitAvatar = row.agent.avatar?.id ? row.agent.avatar : null
        const profile = typeof resolveProfileWithAvatarRules === 'function'
          ? resolveProfileWithAvatarRules({
            profile: row.agent,
            agentId: row.agent.id ?? row.agent_id ?? botSession?.agent_id ?? row.agent.name,
            agentType: row.agent.type ?? row.agent_type ?? botSession?.agent_type,
            model: row.model ?? botSession?.model,
            rules: avatarRules?.rules,
            avatars: avatarLibrary?.avatars,
            explicitAvatar,
          })
          : row.agent
        const resolved = profile?.avatar ? profile : (row.agent.avatar ? { ...profile, avatar: row.agent.avatar } : profile)
        return h(AgentAvatar, { profile: resolved, host: host.id, size: 20, mediaWidth: 80, status: status ?? (row.running ? 'running' : 'idle') })
      }
    }
    if (botSession && (botSession.agent || botSession.agent_id || botSession.agent_type || botSession.model)) {
      const agentInfo = typeof panelAgentProfile === 'function'
        ? panelAgentProfile(botSession, { agents: roster?.agents })
        : { type: botSession.agent_type ?? null, name: botSession.agent ?? 'Agent', profile: botSession.agent_type ? { type: botSession.agent_type } : { type: 'custom' } }
      const profile = typeof resolveProfileWithAvatarRules === 'function'
        ? resolveProfileWithAvatarRules({
          profile: agentInfo.profile,
          agentId: botSession.agent_id ?? botSession.agent ?? agentInfo.type,
          agentType: botSession.agent_type ?? agentInfo.type,
          model: botSession.model,
          rules: avatarRules?.rules,
          avatars: avatarLibrary?.avatars,
        })
        : agentInfo.profile
      return h(AgentAvatar, { profile, host: 'local', size: 20, mediaWidth: 80, status: status ?? 'idle' })
    }
    return null
  }
  // Model and effort open as native submenus beside one stable root list, so choosing never swaps panes or moves focus.
  function ModelControl({ sessionId, sessions }) {
    const { data, busy, error, store, id } = useDirectory(sessionId, sessions), [open, setOpen] = useState(false), chosen = useRef(null)
    useEffect(() => { setOpen(false) }, [id])
    // The native submenu can replay a stale "focus first child" when its rows change after a choice; keep focus on the chosen row.
    ;(React.useLayoutEffect ?? useEffect)(() => {
      const row = chosen.current
      if (!row) return
      if (open && row.isConnected && document.activeElement !== row && row.closest('[role=menu]')?.contains(document.activeElement)) row.focus()
      if (!busy || !open) chosen.current = null
    })
    const current = data?.currentProfile ?? data?.profiles.find(p => p.id === data.selectedProfileId)
    const models = data?.models ?? []
    const selected = selectedCatalogModel(models, data?.selection)
    const efforts = selected?.reasoningEfforts ?? [], effort = data?.selection?.reasoningEffort ?? selected?.defaultReasoningEffort
    // Only a model that advertises parameters gets rows; switching back to one without them hides the rows again.
    const configOptions = selected?.modelConfigOptions ?? [], config = data?.modelConfig ?? {}
    const effortLabel = efforts.find(row => row.id === effort)?.name ?? effort
    const label = [selected?.name ?? selected?.id ?? (data?.modelsPending ? data.selection?.model ?? '正在读取模型…' : data ? '选择模型' : '正在读取模型…'), effortLabel, data?.fast && !/\bfast\b/i.test(selected?.name ?? '') ? 'Fast' : undefined].filter(Boolean).join(' · ')
    const close = () => setOpen(false)
    const operate = body => { if (busy) return; void store.operate({ action: 'select', profileId: current.id, sessionId: id, ...body }).catch(() => {}) }
    const option = (name, value) => h('span', { className: 'kode-option' }, h('span', null, name), h('span', { className: 'kode-secondary' }, value))
    const choice = (id, name, checked) => ({ id, icon: checked ? h(IconCheckOutlineRegular, { size: 16, 'aria-hidden': true }) : h('span', { className: 'kode-model-choice-mark' }),
      label: h('span', { className: 'kode-model-choice', 'aria-current': checked ? 'true' : undefined }, name) })
    const modelRows = models.map((model, index) => choice(`model:${index}`, model.name ?? model.id, model === selected))
    const items = [{ id: 'models', label: option('模型', selected?.name ?? selected?.id ?? '未选择'),
      submenu: modelRows.length ? modelRows : [{ id: 'empty', disabled: true, label: h('span', { className: 'kode-model-choice' }, data?.modelError ? '模型读取失败' : data?.modelsPending ? '正在读取模型…' : '暂无可用模型') }] }]
    if (efforts.length) items.push({ id: 'effort', disabled: efforts.length < 2, label: option('推理强度', effortLabel ?? '默认'),
      submenu: efforts.map(row => choice(`effort:${row.id}`, row.name ?? row.id, row.id === effort)) })
    if (selected?.fastCapability) items.push({ id: 'fast', label: h('span', { className: 'kode-option' }, h('span', null, 'Fast'), h(FastSwitch, { checked: data?.fast, disabled: busy, onChange: fast => operate({ provider: selected.provider, model: selected.id, reasoningEffort: effort, fast }) })) })
    for (const [index, parameter] of configOptions.entries()) {
      const choices = parameter.options ?? [], value = config[parameter.id] ?? parameter.defaultValue
      items.push({ id: `config:${index}`, disabled: choices.length < 2, label: option(parameter.name ?? parameter.id, choices.find(row => row.value === value)?.name ?? value ?? '默认'),
        submenu: choices.map((row, choiceIndex) => choice(`config:${index}:${choiceIndex}`, row.name ?? row.value, row.value === value)) })
    }
    items.push({ type: 'separator' }, { id: 'reload', label: '重新读取模型' })
    return h('div', { className: 'kode-model-control' }, h(Menu, { open, onClose: close, items, side: 'top', align: 'end', portal: true, listClassName: 'kode-model-menu', submenuBackLabel: '模型与参数',
      onSelect: value => {
        if (value === 'reload') { close(); void store.load(true); return }
        chosen.current = document.activeElement?.getAttribute?.('role') === 'menuitem' ? document.activeElement : null
        if (value.startsWith('model:')) { const model = models[Number(value.slice(6))]; if (model && model !== selected) operate({ provider: model.provider, model: model.id }); return }
        if (value.startsWith('effort:') && value.slice(7) !== effort) operate({ provider: selected.provider, model: selected.id, reasoningEffort: value.slice(7) })
        // Only the changed parameter is sent; the backend keeps the rest of this model's saved values.
        if (value.startsWith('config:')) {
          const [index, choiceIndex] = value.slice(7).split(':').map(Number), parameter = configOptions[index], row = parameter?.options?.[choiceIndex]
          if (row && row.value !== (config[parameter.id] ?? parameter.defaultValue)) operate({ provider: selected.provider, model: selected.id, modelConfig: { [parameter.id]: row.value } })
        }
      },
      anchor: h(Trigger, { model: true, label, open, disabled: busy || !id || !current, onClick: () => setOpen(!open) }),
      footer: error || data?.modelError ? [{ id: 'model-error', disabled: true, label: h('div', { className: 'kode-menu-note', role: 'alert' }, error || '请检查 Agent 的安装与登录状态。') }] : undefined,
    }), h(Failure, { text: error }))
  }
  function selectedCatalogModel(models, selection) {
    const model = selection?.model
    const selected = models.find(row => row.id === model && (!row.provider || row.provider === selection?.provider))
    return selected ?? (model === 'default' ? models.find(row => row.isDefault) ?? models[0] : undefined)
  }
  const AVATAR_RULE_FAMILY_GROUPS = [
    {
      vendor: 'Claude 系列',
      items: [
        { id: 'claude', label: 'claude' },
        { id: 'claude-opus', label: 'claude-opus' },
        { id: 'claude-sonnet', label: 'claude-sonnet' },
        { id: 'claude-haiku', label: 'claude-haiku' },
      ],
    },
    {
      vendor: 'GPT 系列',
      items: [
        { id: 'gpt', label: 'gpt' },
        { id: 'gpt-astra', label: 'gpt-astra' },
        { id: 'gpt-sol', label: 'gpt-sol' },
        { id: 'gpt-codex', label: 'gpt-codex' },
      ],
    },
    {
      vendor: 'DeepSeek 系列',
      items: [
        { id: 'deepseek', label: 'deepseek' },
        { id: 'deepseek-flash', label: 'deepseek-flash' },
      ],
    },
    {
      vendor: 'Gemini 系列',
      items: [
        { id: 'gemini', label: 'gemini' },
        { id: 'gemini-neon', label: 'gemini-neon' },
        { id: 'gemini-hydrogen', label: 'gemini-hydrogen' },
      ],
    },
    {
      vendor: '更多模型家族',
      items: [
        { id: 'glm', label: 'glm' },
        { id: 'grok', label: 'grok' },
        { id: 'kimi', label: 'kimi' },
        { id: 'minimax', label: 'minimax' },
        { id: 'qwen', label: 'qwen' },
        { id: 'hunyuan', label: 'hunyuan' },
        { id: 'doubao', label: 'doubao' },
      ],
    },
  ]
  const AVATAR_RULE_ALL_FAMILIES = AVATAR_RULE_FAMILY_GROUPS.flatMap(group => group.items.map(item => item.id))
  const AVATAR_RULE_BUILTIN_AGENTS = [
    { id: 'claude', name: 'Claude Code', type: 'claude', origin: 'builtin' },
    { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin' },
    { id: 'antigravity', name: 'Antigravity', type: 'antigravity', origin: 'builtin' },
    { id: 'dsh', name: 'DeepSeek Harness', type: 'dsh', origin: 'builtin' },
    { id: 'cursor', name: 'Cursor', type: 'cursor', origin: 'builtin' },
    { id: 'codebuddy', name: 'CodeBuddy', type: 'codebuddy', origin: 'builtin' },
  ]
  const AVATAR_RULE_SANDBOX_SAMPLES = [
    { agentId: 'claude', model: 'tclaude-opus-4.6[1m]' },
    { agentId: 'codex', model: 'tcodex/gpt-6.3-astra[272k]' },
    { agentId: 'claude', model: 'us.anthropic.claude-sonnet-4-5(high)' },
    { agentId: 'dsh', model: 'deepseek/deepseek-v4.2-flash-20260301' },
    { agentId: 'antigravity', model: 'google/gemini-4.5-neon(high)' },
    { agentId: 'cursor', model: 'kimi-k2-thinking' },
  ]
  const AVATAR_RULE_CUSTOM_MODES = [
    { value: 'contains', label: '包含' },
    { value: 'prefix', label: '前缀' },
    { value: 'exact', label: '精确' },
  ]
  const AVATAR_RULES_PREVIEW_KEY = 'kode.avatar-rules-preview.v1'
  function normalizeModelForAvatarRules(rawInput) {
    const raw = String(rawInput ?? '').trim()
    if (!raw) return { raw: '', stripped: [], clean: '', versionless: '', families: [] }
    const stripped = []
    let text = raw.toLowerCase()
    text = text.replace(/(\[[^\]]+\]|\([^)]+\))/g, match => {
      stripped.push({ text: match, kind: 'param' })
      return ''
    }).trim()
    const prefixPatterns = [
      { re: /^(?:us|eu|ap|global)\./, kind: 'region' },
      { re: /^(?:anthropic|openai|google|deepseek|openrouter|bedrock|vertex|azure|xai|zhipu|moonshot|minimax|qwen|alibaba|tencent|bytedance|volcengine|doubao|hunyuan)[./]/, kind: 'vendor' },
      { re: /^(?:tclaude|tcodex|tgemini|tcursor|kode-agent-[^/]+)\//, kind: 'wrapper' },
    ]
    let changed = true
    while (changed) {
      changed = false
      for (const pat of prefixPatterns) {
        const match = text.match(pat.re)
        if (match) {
          stripped.push({ text: match[0], kind: pat.kind })
          text = text.slice(match[0].length)
          changed = true
        }
      }
    }
    const slashIndex = text.lastIndexOf('/')
    if (slashIndex >= 0 && slashIndex < text.length - 1) {
      stripped.push({ text: text.slice(0, slashIndex + 1), kind: 'vendor' })
      text = text.slice(slashIndex + 1)
    }
    if (/^tclaude-claude-/.test(text)) {
      stripped.push({ text: 'tclaude-', kind: 'wrapper' })
      text = text.slice(8)
    } else if (/^tclaude-/.test(text)) {
      stripped.push({ text: 't', kind: 'wrapper' })
      text = text.slice(1)
    } else if (/^tcodex-/.test(text)) {
      stripped.push({ text: 'tcodex-', kind: 'wrapper' })
      text = text.slice(7)
    }
    const suffixPatterns = [
      { re: /-v\d+(?::\d+)?$/, kind: 'endpoint' },
      { re: /:\d+$/, kind: 'revision' },
      { re: /-20\d{2}-?\d{2}-?\d{2}$/, kind: 'date' },
      { re: /-preview(?:-\d{2}-\d{2})?$/, kind: 'preview' },
      { re: /-(?:latest|xhigh|high|medium|low|fast)$/, kind: 'tier' },
    ]
    changed = true
    while (changed) {
      changed = false
      for (const pat of suffixPatterns) {
        const match = text.match(pat.re)
        if (match) {
          stripped.push({ text: match[0], kind: pat.kind })
          text = text.slice(0, -match[0].length)
          changed = true
        }
      }
    }
    const clean = text
    const tokens = clean.split(/[-_]+/).filter(Boolean)
    const keepTokens = []
    const versionedStems = new Set(['claude', 'gpt', 'deepseek', 'gemini', 'glm', 'grok', 'kimi', 'minimax', 'qwen', 'hunyuan', 'doubao'])
    for (const token of tokens) {
      if (/^v?\d+(?:\.\d+)*$/.test(token)) {
        stripped.push({ text: token, kind: 'version' })
      } else {
        const attached = token.match(/^([a-z]+)(\d+(?:\.\d+)*[a-z]?)$/)
        if (attached && versionedStems.has(attached[1])) {
          keepTokens.push(attached[1])
          stripped.push({ text: attached[2], kind: 'version' })
        } else {
          keepTokens.push(token)
        }
      }
    }
    const versionless = keepTokens.join('-')
    const families = new Set()
    const hasToken = token => keepTokens.includes(token)
    const hasPart = part => keepTokens.includes(part) || versionless.includes(part)
    if (hasPart('claude') || hasToken('opus') || hasToken('sonnet') || hasToken('haiku')) {
      families.add('claude')
      if (hasPart('opus')) families.add('claude-opus')
      if (hasPart('sonnet')) families.add('claude-sonnet')
      if (hasPart('haiku')) families.add('claude-haiku')
    }
    if (hasPart('gpt') || hasPart('codex')) {
      families.add('gpt')
      if (hasPart('astra')) families.add('gpt-astra')
      if (hasPart('sol')) families.add('gpt-sol')
      if (hasPart('codex')) families.add('gpt-codex')
    }
    if (hasPart('deepseek')) {
      families.add('deepseek')
      if (hasPart('flash')) families.add('deepseek-flash')
    }
    if (hasPart('gemini')) {
      families.add('gemini')
      if (hasPart('neon')) families.add('gemini-neon')
      if (hasPart('hydrogen')) families.add('gemini-hydrogen')
    }
    for (const family of ['glm', 'grok', 'kimi', 'minimax', 'qwen', 'hunyuan', 'doubao']) {
      if (hasPart(family)) families.add(family)
    }
    return { raw, stripped, clean, versionless, families: [...families] }
  }
  function normalizeCustomModelEntry(entry) {
    if (typeof entry === 'string') {
      const value = entry.trim()
      return value ? { mode: 'contains', value } : null
    }
    if (!entry || typeof entry !== 'object') return null
    const value = String(entry.value ?? '').trim()
    if (!value) return null
    const mode = ['contains', 'prefix', 'exact'].includes(entry.mode) ? entry.mode : 'contains'
    return { mode, value }
  }
  function normalizeAvatarRule(raw, index = 0) {
    if (!raw || typeof raw !== 'object') return null
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `rule-${index + 1}`
    const enabled = raw.enabled !== false
    const rawAgents = Array.isArray(raw.agents)
      ? raw.agents.map(item => String(item ?? '').trim()).filter(Boolean).map(item => (item === '*' || item.toLowerCase() === 'all' ? 'all' : item))
      : []
    const agents = rawAgents.length === 0 || rawAgents.includes('all') ? ['all'] : [...new Set(rawAgents)]
    let families = []
    let custom = []
    if (Array.isArray(raw.models)) {
      families = raw.models.map(item => String(item ?? '').trim()).filter(Boolean)
    } else if (raw.models && typeof raw.models === 'object') {
      families = Array.isArray(raw.models.families) ? raw.models.families.map(item => String(item ?? '').trim()).filter(Boolean) : []
      custom = Array.isArray(raw.models.custom) ? raw.models.custom.map(normalizeCustomModelEntry).filter(Boolean) : []
    }
    if (Array.isArray(raw.customPatterns)) {
      custom = [...custom, ...raw.customPatterns.map(normalizeCustomModelEntry).filter(Boolean)]
    }
    families = families.map(item => (item === '*' || item.toLowerCase() === 'all' ? 'all' : item))
    families = families.includes('all') || (families.length === 0 && custom.length === 0) ? ['all'] : [...new Set(families)]
    const avatarId = typeof raw.avatarId === 'string' && raw.avatarId.trim() ? raw.avatarId.trim() : null
    return { id, enabled, agents, models: { families, custom }, avatarId }
  }
  function serializeAvatarRules(rules) {
    return (Array.isArray(rules) ? rules : []).map((rule, index) => normalizeAvatarRule(rule, index)).filter(Boolean)
  }
  function evaluateAvatarRule(rule, agentTarget, rawModelId) {
    if (!rule || rule.enabled === false) return { matched: false, reasonKind: 'disabled' }
    const agents = Array.isArray(rule.agents) ? rule.agents : []
    const agentAll = agents.length === 0 || agents.some(item => item === '*' || String(item).trim().toLowerCase() === 'all')
    const rawTargets = Array.isArray(agentTarget) ? agentTarget : [agentTarget]
    const targetCandidates = new Set(rawTargets.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean))
    const agentHit = agentAll || agents.some(item => targetCandidates.has(String(item ?? '').trim().toLowerCase()))
    if (!agentHit) return { matched: false, reasonKind: 'agent' }
    const families = Array.isArray(rule.models?.families) ? rule.models.families : []
    const custom = Array.isArray(rule.models?.custom) ? rule.models.custom : []
    const modelAll = families.some(item => item === '*' || String(item).trim().toLowerCase() === 'all') || (families.length === 0 && custom.length === 0)
    if (modelAll) return { matched: true, agentAll, matchKind: 'all-models' }
    const norm = normalizeModelForAvatarRules(rawModelId)
    const rawLower = String(rawModelId ?? '').trim().toLowerCase()
    for (const family of families) {
      if (norm.families.includes(String(family).toLowerCase())) {
        return { matched: true, agentAll, matchKind: 'family', matchValue: family }
      }
    }
    for (const entry of custom) {
      const normalized = normalizeCustomModelEntry(entry)
      if (!normalized) continue
      const needle = normalized.value.toLowerCase()
      let ok = false
      if (normalized.mode === 'exact') ok = rawLower === needle || norm.clean === needle
      else if (normalized.mode === 'prefix') ok = norm.clean.startsWith(needle) || rawLower.startsWith(needle) || norm.versionless.startsWith(needle)
      else ok = norm.clean.includes(needle) || rawLower.includes(needle) || norm.versionless.includes(needle)
      if (ok) return { matched: true, agentAll, matchKind: 'custom', matchMode: normalized.mode, matchValue: normalized.value }
    }
    return { matched: false, reasonKind: 'model' }
  }
  function resolveAvatarRules(rules, agentId, rawModelId) {
    const norm = normalizeModelForAvatarRules(rawModelId)
    const list = Array.isArray(rules) ? rules : []
    for (let index = 0; index < list.length; index++) {
      const rule = list[index]
      const result = evaluateAvatarRule(rule, agentId, rawModelId)
      if (result.matched) return { winner: { rule, index, ...result }, norm }
    }
    return { winner: null, norm }
  }
  let avatarRulesState = { rules: [], loaded: false, busy: false, fallback: false, error: '', notice: '' }
  let avatarRulesPending
  const avatarRulesListeners = new Set()
  const avatarRulesSubscribe = fn => { avatarRulesListeners.add(fn); return () => avatarRulesListeners.delete(fn) }
  const avatarRulesSnapshot = () => avatarRulesState
  function publishAvatarRules(patch) {
    avatarRulesState = { ...avatarRulesState, ...patch }
    for (const listener of avatarRulesListeners) listener()
  }
  function isUnsupportedAvatarRulesError(error) {
    const message = String(error?.message ?? '')
    return error?.code === 'KODE_SERVICE_UPDATE_REQUIRED' || /unknown Agent operation|HTTP 404|接口不存在|unsupported/i.test(message)
  }
  function defaultRecommendedAvatarRules(avatars = []) {
    const pick = index => avatars[index]?.id ?? null
    return [
      { id: 'rule-claude-opus', enabled: true, agents: ['all'], models: { families: ['claude-opus'], custom: [] }, avatarId: pick(0) },
      { id: 'rule-claude-sonnet', enabled: true, agents: ['all'], models: { families: ['claude-sonnet'], custom: [] }, avatarId: pick(1) },
      { id: 'rule-gpt-astra', enabled: true, agents: ['all'], models: { families: ['gpt-astra', 'gpt-codex'], custom: [] }, avatarId: pick(2) },
      { id: 'rule-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: pick(3) },
      { id: 'rule-gemini', enabled: true, agents: ['all'], models: { families: ['gemini-neon', 'gemini-hydrogen'], custom: [] }, avatarId: pick(4) },
    ]
  }
  function readPreviewAvatarRules(avatars) {
    try {
      const raw = globalThis.localStorage?.getItem(AVATAR_RULES_PREVIEW_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) return serializeAvatarRules(parsed)
      }
    } catch {}
    return defaultRecommendedAvatarRules(avatars)
  }
  function writePreviewAvatarRules(rules) {
    try { globalThis.localStorage?.setItem(AVATAR_RULES_PREVIEW_KEY, JSON.stringify(rules)) } catch {}
  }
  async function loadAvatarRules(host = 'local', force = false) {
    if (force && avatarRulesPending) await avatarRulesPending
    if (avatarRulesPending) return avatarRulesPending
    if (avatarRulesState.loaded && !force) return avatarRulesState
    avatarRulesPending = (async () => {
      try {
        const value = await call({ action: 'avatar-rules-get' }, undefined, false, host)
        const rules = serializeAvatarRules(value?.avatarRules ?? value?.rules ?? (Array.isArray(value) ? value : []))
        publishAvatarRules({ rules, loaded: true, fallback: false, error: '', notice: '' })
      } catch (error) {
        if (isUnsupportedAvatarRulesError(error)) {
          const rules = readPreviewAvatarRules(typeof avatarSnapshot !== 'undefined' ? avatarSnapshot?.avatars : [])
          publishAvatarRules({ rules, loaded: true, fallback: true, error: '', notice: '当前主机服务暂不支持同步头像规则，已切换至本地预览模式。' })
        } else {
          publishAvatarRules({ loaded: true, error: error?.message || '无法读取头像规则，请重试。' })
        }
      } finally {
        avatarRulesPending = undefined
      }
      return avatarRulesState
    })()
    return avatarRulesPending
  }
  async function saveAvatarRules(nextRules, host = 'local') {
    const payload = serializeAvatarRules(nextRules)
    const previous = avatarRulesState.rules
    publishAvatarRules({ rules: payload, busy: true, error: '' })
    if (avatarRulesState.fallback) {
      writePreviewAvatarRules(payload)
      publishAvatarRules({ rules: payload, busy: false, notice: '当前主机服务暂不支持同步头像规则，更改已保存在本地预览中。' })
      return payload
    }
    try {
      const value = await call({ action: 'avatar-rules-save', rules: payload }, undefined, false, host)
      const saved = value && (Array.isArray(value.avatarRules) || Array.isArray(value.rules))
        ? serializeAvatarRules(value.avatarRules ?? value.rules)
        : payload
      publishAvatarRules({ rules: saved, busy: false, error: '', notice: '' })
      if (typeof refreshWorkspaceDirectory === 'function') await refreshWorkspaceDirectory()
      if (typeof stores !== 'undefined') for (const entry of stores.values()) void entry.load?.()
      return saved
    } catch (error) {
      if (isUnsupportedAvatarRulesError(error)) {
        writePreviewAvatarRules(payload)
        publishAvatarRules({ rules: payload, busy: false, fallback: true, error: '', notice: '当前主机服务暂不支持同步头像规则，更改已保存在本地预览中。' })
        return payload
      }
      publishAvatarRules({ rules: previous, busy: false, error: error?.message || '无法保存头像规则，请重试。' })
      return previous
    }
  }
  async function resetAvatarRules(host = 'local') {
    const previous = avatarRulesState.rules
    publishAvatarRules({ busy: true, error: '' })
    const avatars = typeof avatarSnapshot !== 'undefined' ? avatarSnapshot?.avatars : []
    if (avatarRulesState.fallback) {
      const defaults = defaultRecommendedAvatarRules(avatars)
      writePreviewAvatarRules(defaults)
      publishAvatarRules({ rules: defaults, busy: false, notice: '已恢复按模型推荐的默认头像规则（本地预览模式）。' })
      return defaults
    }
    try {
      const value = await call({ action: 'avatar-rules-reset' }, undefined, false, host)
      const rules = value && (Array.isArray(value.avatarRules) || Array.isArray(value.rules))
        ? serializeAvatarRules(value.avatarRules ?? value.rules)
        : defaultRecommendedAvatarRules(avatars)
      publishAvatarRules({ rules, busy: false, error: '', notice: '已恢复按模型推荐的默认头像规则。' })
      if (typeof refreshWorkspaceDirectory === 'function') await refreshWorkspaceDirectory()
      if (typeof stores !== 'undefined') for (const entry of stores.values()) void entry.load?.()
      return rules
    } catch (error) {
      if (isUnsupportedAvatarRulesError(error)) {
        const defaults = defaultRecommendedAvatarRules(avatars)
        writePreviewAvatarRules(defaults)
        publishAvatarRules({ rules: defaults, busy: false, fallback: true, error: '', notice: '当前主机服务暂不支持同步头像规则，已恢复按模型推荐的默认头像规则（本地预览模式）。' })
        return defaults
      }
      publishAvatarRules({ rules: previous, busy: false, error: error?.message || '无法恢复默认头像规则，请重试。' })
      return previous
    }
  }
  function useAvatarRules(host = 'local', enabled = true) {
    const snapshot = useSyncExternalStore(avatarRulesSubscribe, avatarRulesSnapshot)
    useEffect(() => { if (enabled) void loadAvatarRules(host) }, [host, enabled])
    return snapshot
  }
  function avatarArtworkById(avatars, avatarId) {
    if (!avatarId || !Array.isArray(avatars)) return null
    return avatars.find(row => row.id === avatarId || row.aliases?.includes(avatarId)) ?? null
  }
  function avatarObjectForId(avatars, avatarId) {
    if (!avatarId) return null
    const artwork = avatarArtworkById(avatars, avatarId)
    if (artwork) return artwork
    const fallbackUrl = `/api/kode/avatars/media?avatar=${encodeURIComponent(avatarId)}&state=idle`
    const snap = typeof avatarSnapshot === 'object' ? avatarSnapshot : null
    if (snap && !snap.loaded && !snap.error) return { id: avatarId, fallbackUrl }
    return { id: avatarId, url: fallbackUrl }
  }
  function resolveProfileWithAvatarRules({ profile, agentId, agentType, model, rules, avatars, explicitAvatar } = {}) {
    const base = profile && typeof profile === 'object' ? profile : { type: agentType || 'custom' }
    if (explicitAvatar?.id) {
      const artwork = avatarArtworkById(avatars, explicitAvatar.id)
      return { ...base, avatar: artwork ?? (explicitAvatar.url ? explicitAvatar : avatarObjectForId(avatars, explicitAvatar.id)) }
    }
    if (explicitAvatar?.url) {
      return { ...base, avatar: explicitAvatar }
    }
    const agentCandidates = [agentId, base.id, agentType, base.type, base.backend]
      .map(value => String(value ?? '').trim())
      .filter(Boolean)
    const ruleList = Array.isArray(rules) ? rules : avatarRulesState.rules
    if (ruleList?.length && agentCandidates.length) {
      const { winner } = resolveAvatarRules(ruleList, agentCandidates, model)
      if (winner?.rule?.avatarId) {
        return { ...base, avatar: avatarObjectForId(avatars, winner.rule.avatarId) }
      }
    }
    return { ...base, avatar: null }
  }
  function avatarRulePreviewProfile(rule, agentMap, avatars) {
    const firstAgentId = (rule?.agents ?? []).find(id => id && id !== 'all' && id !== '*')
    const agent = (firstAgentId && agentMap.get(firstAgentId)) ?? { id: 'dsh', name: 'DeepSeek Harness', type: 'dsh' }
    return {
      ...agent,
      avatar: avatarObjectForId(avatars, rule?.avatarId),
    }
  }
  function avatarRuleCustomModeLabel(mode) {
    return { contains: '包含', prefix: '前缀', exact: '精确' }[mode] ?? '包含'
  }
  const emptyAvatarRulesDir = Object.freeze({ data: null })
  const getEmptyAvatarRulesDir = () => emptyAvatarRulesDir
  function AvatarRulesSettings({ host = 'local', profiles: providedProfiles }) {
    const rulesState = useAvatarRules(host)
    const library = useAvatarLibrary()
    const dirStore = typeof directory === 'function' ? directory(undefined, host, true) : null
    const dirSnapshot = useSyncExternalStore(dirStore?.subscribe ?? emptyAvatarSubscribe, dirStore?.getSnapshot ?? getEmptyAvatarRulesDir)
    useEffect(() => { if (!providedProfiles && dirStore) void dirStore.load() }, [providedProfiles, dirStore])
    const baseProfiles = providedProfiles ?? dirSnapshot.data?.profiles ?? AVATAR_RULE_BUILTIN_AGENTS
    const agentOptions = useMemo(() => {
      const list = [...baseProfiles]
      const seen = new Set(list.map(row => row.id))
      for (const rule of rulesState.rules) {
        for (const id of rule.agents ?? []) {
          if (id && id !== 'all' && id !== '*' && !seen.has(id)) {
            seen.add(id)
            list.push({ id, name: id, type: 'custom', origin: 'custom' })
          }
        }
      }
      return list
    }, [baseProfiles, rulesState.rules])
    const agentMap = useMemo(() => new Map(agentOptions.map(row => [row.id, row])), [agentOptions])
    const [expandedId, setExpandedId] = useState(null)
    const [dragId, setDragId] = useState(null)
    const [dragOverId, setDragOverId] = useState(null)
    const [customDrafts, setCustomDrafts] = useState({})
    const [testerAgentId, setTesterAgentId] = useState(() => agentOptions[0]?.id ?? 'claude')
    const [testerModel, setTesterModel] = useState('tclaude-opus-4.6[1m]')
    const effectiveTesterAgent = agentMap.has(testerAgentId) ? testerAgentId : (agentOptions[0]?.id ?? testerAgentId)
    const sandboxEval = useMemo(() => resolveAvatarRules(rulesState.rules, effectiveTesterAgent, testerModel), [rulesState.rules, effectiveTesterAgent, testerModel])
    const hitRuleId = sandboxEval.winner?.rule?.id ?? null
    const enabledCount = rulesState.rules.filter(rule => rule.enabled).length

    const commit = nextRules => { void saveAvatarRules(nextRules, host) }
    const addRule = () => {
      const id = `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const next = { id, enabled: true, agents: ['all'], models: { families: ['all'], custom: [] }, avatarId: null }
      setExpandedId(id)
      commit([next, ...rulesState.rules])
    }
    const updateRule = (id, updater) => {
      const next = rulesState.rules.map(rule => rule.id === id ? (typeof updater === 'function' ? updater(rule) : { ...rule, ...updater }) : rule)
      commit(next)
    }
    const moveRule = (fromIndex, toIndex) => {
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex || fromIndex >= rulesState.rules.length || toIndex >= rulesState.rules.length) return
      const next = rulesState.rules.slice()
      const [item] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, item)
      commit(next)
    }
    const deleteRule = id => {
      if (expandedId === id) setExpandedId(null)
      commit(rulesState.rules.filter(rule => rule.id !== id))
    }
    const isWildcardToken = value => value === 'all' || value === '*'
    const toggleAgent = (rule, agentId) => {
      if (isWildcardToken(agentId)) { updateRule(rule.id, { agents: ['all'] }); return }
      const current = (rule.agents ?? []).filter(item => !isWildcardToken(item))
      const index = current.indexOf(agentId)
      if (index >= 0) current.splice(index, 1)
      else current.push(agentId)
      updateRule(rule.id, { agents: current.length ? current : ['all'] })
    }
    const toggleFamily = (rule, familyId) => {
      if (isWildcardToken(familyId)) {
        updateRule(rule.id, { models: { families: ['all'], custom: [] } })
        return
      }
      const current = (rule.models?.families ?? []).filter(item => !isWildcardToken(item))
      const custom = rule.models?.custom ?? []
      const index = current.indexOf(familyId)
      if (index >= 0) current.splice(index, 1)
      else current.push(familyId)
      updateRule(rule.id, { models: { families: current.length || custom.length ? current : ['all'], custom } })
    }
    const draftFor = ruleId => customDrafts[ruleId] ?? { mode: 'contains', value: '' }
    const setDraftFor = (ruleId, patch) => setCustomDrafts(prev => ({ ...prev, [ruleId]: { ...(prev[ruleId] ?? { mode: 'contains', value: '' }), ...patch } }))
    const addCustomPattern = rule => {
      const draft = draftFor(rule.id)
      const value = draft.value.trim()
      if (!value) return
      const mode = ['contains', 'prefix', 'exact'].includes(draft.mode) ? draft.mode : 'contains'
      const existing = rule.models?.custom ?? []
      if (!existing.some(item => item.mode === mode && item.value.toLowerCase() === value.toLowerCase())) {
        const families = (rule.models?.families ?? []).filter(item => !isWildcardToken(item))
        updateRule(rule.id, { models: { families, custom: [...existing, { mode, value }] } })
      }
      setDraftFor(rule.id, { value: '' })
    }
    const removeCustomPattern = (rule, idx) => {
      const custom = (rule.models?.custom ?? []).filter((_, index) => index !== idx)
      const families = (rule.models?.families ?? []).filter(item => !isWildcardToken(item))
      updateRule(rule.id, { models: { families: families.length || custom.length ? families : ['all'], custom } })
    }
    const openRuleAvatarPicker = rule => {
      openAvatarDialog({
        ruleMode: true,
        ruleId: rule.id,
        host,
        avatarId: rule.avatarId,
        title: '选择规则头像与背景',
        profile: avatarRulePreviewProfile(rule, agentMap, library.avatars),
        onPick: async avatarId => {
          const next = avatarRulesState.rules.map(item => item.id === rule.id ? { ...item, avatarId: avatarId ?? null } : item)
          await saveAvatarRules(next, host)
        },
      })
    }
    const renderAgentPills = rule => {
      const isAll = !rule.agents?.length || rule.agents.some(isWildcardToken)
      if (isAll) return [h('span', { key: 'all', className: 'kode-rule-pill is-agent is-all' }, '全部 CLI')]
      return rule.agents.map(id => h('span', { key: id, className: 'kode-rule-pill is-agent' }, agentMap.get(id)?.name ?? id))
    }
    const renderModelPills = rule => {
      const families = rule.models?.families ?? []
      const custom = rule.models?.custom ?? []
      if ((families.some(isWildcardToken) || families.length === 0) && custom.length === 0) {
        return [h('span', { key: 'all', className: 'kode-rule-pill is-model is-all' }, '全部模型')]
      }
      return [
        ...families.filter(f => !isWildcardToken(f)).map(family => h('span', { key: `f:${family}`, className: 'kode-rule-pill is-model' }, family)),
        ...custom.map((entry, idx) => h('span', { key: `c:${idx}:${entry.mode}:${entry.value}`, className: 'kode-rule-pill is-custom' },
          `${kodeT(avatarRuleCustomModeLabel(entry.mode))}:${entry.value}`)),
      ]
    }
    const testerAgent = agentMap.get(effectiveTesterAgent) ?? { id: effectiveTesterAgent, name: effectiveTesterAgent, type: effectiveTesterAgent }
    const winnerArtwork = sandboxEval.winner?.rule?.avatarId ? avatarArtworkById(library.avatars, sandboxEval.winner.rule.avatarId) : null
    const sandboxPreviewProfile = sandboxEval.winner?.rule?.avatarId
      ? { ...testerAgent, avatar: avatarObjectForId(library.avatars, sandboxEval.winner.rule.avatarId) }
      : { ...testerAgent, avatar: null }
    const sandboxMatchDetail = sandboxEval.winner
      ? `${sandboxEval.winner.agentAll ? kodeT('全部 CLI') : testerAgent.name} × ${
        sandboxEval.winner.matchKind === 'all-models' ? kodeT('全部模型')
          : sandboxEval.winner.matchKind === 'family' ? kodeT('家族 {family}', { family: sandboxEval.winner.matchValue })
            : `${kodeT(avatarRuleCustomModeLabel(sandboxEval.winner.matchMode))}:${sandboxEval.winner.matchValue}`
      }`
      : ''

    return h('div', { className: 'kode-avatar-rules-section' },
      h('div', { className: 'kode-avatar-rules-header' },
        h('div', { className: 'kode-avatar-rules-heading' },
          h(SettingsTitle, { icon: IconSparkleRegular, note: '伙伴头像独立、单会话可单独覆盖；此处规则自上而下第一条命中生效。' }, '会话头像规则'),
          h(SettingsTag, { tone: 'version' }, kodeT('{enabled}/{total} 启用', { enabled: enabledCount, total: rulesState.rules.length }))),
        h('div', { className: 'kode-avatar-rules-toolbar' },
          h(Button, { size: 'sm', variant: 'primary', disabled: rulesState.busy, onClick: addRule }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '新增规则'),
          h(Button, { size: 'sm', variant: 'outline', disabled: rulesState.busy, onClick: () => void resetAvatarRules(host) }, '恢复默认（按模型推荐）'))),
      rulesState.notice && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'info', text: rulesState.notice, className: 'kode-avatar-rules-notice' })
        : h('p', { className: 'kode-config-note kode-avatar-rules-notice', role: 'status' }, rulesState.notice)),
      typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'error', text: rulesState.error })
        : h(Failure, { text: rulesState.error }),
      h('div', { className: 'kode-settings-card kode-avatar-rules-card' },
        !rulesState.loaded && !rulesState.error && h('div', { className: 'kode-avatar-rules-empty' }, h(LoadingStatus, { label: '正在读取头像规则' })),
        rulesState.loaded && rulesState.rules.length === 0 && (typeof KodeEmptyState === 'function'
          ? h(KodeEmptyState, { compact: true, description: '暂无规则，点击「新增规则」或「恢复默认（按模型推荐）」开始配置。', className: 'kode-avatar-rules-empty' })
          : h('p', { className: 'kode-config-note kode-avatar-rules-empty' }, '暂无规则，点击「新增规则」或「恢复默认（按模型推荐）」开始配置。')),
        ...rulesState.rules.map((rule, index) => {
          const expanded = expandedId === rule.id
          const isHit = hitRuleId === rule.id
          const isAllAgents = !rule.agents?.length || rule.agents.some(isWildcardToken)
          const isAllModels = (rule.models?.families ?? []).some(isWildcardToken) && !(rule.models?.custom?.length)
          const previewProfile = avatarRulePreviewProfile(rule, agentMap, library.avatars)
          const artwork = avatarArtworkById(library.avatars, rule.avatarId)
          const draft = draftFor(rule.id)
          return h('div', {
            key: rule.id,
            className: `kode-avatar-rule-row${rule.enabled ? '' : ' is-disabled'}${isHit ? ' is-hit' : ''}${dragOverId === rule.id ? ' is-drag-over' : ''}`,
            'data-rule-id': rule.id,
            draggable: true,
            onDragStart: event => { setDragId(rule.id); event.dataTransfer?.setData?.('text/plain', rule.id) },
            onDragOver: event => { event.preventDefault(); if (dragId && dragId !== rule.id) setDragOverId(rule.id) },
            onDragLeave: () => { if (dragOverId === rule.id) setDragOverId(null) },
            onDrop: event => {
              event.preventDefault()
              const fromId = dragId || event.dataTransfer?.getData?.('text/plain')
              const fromIdx = rulesState.rules.findIndex(item => item.id === fromId)
              setDragId(null); setDragOverId(null)
              if (fromIdx >= 0 && fromIdx !== index) moveRule(fromIdx, index)
            },
            onDragEnd: () => { setDragId(null); setDragOverId(null) },
          },
          h('div', { className: 'kode-avatar-rule-head' },
            h('span', { className: 'kode-avatar-rule-reorder' },
              h('button', { type: 'button', className: 'kode-rule-icon-btn', disabled: index === 0 || rulesState.busy, 'aria-label': '上移规则', title: '上移优先级', onClick: () => moveRule(index, index - 1) }, '↑'),
              h('button', { type: 'button', className: 'kode-rule-icon-btn', disabled: index === rulesState.rules.length - 1 || rulesState.busy, 'aria-label': '下移规则', title: '下移优先级', onClick: () => moveRule(index, index + 1) }, '↓')),
            h('span', { className: 'kode-avatar-rule-order' }, `#${index + 1}`),
            h('button', {
              type: 'button',
              className: 'kode-rule-avatar-trigger',
              'aria-label': '选择规则头像与背景',
              title: artwork?.name ?? '默认图标',
              onClick: () => openRuleAvatarPicker(rule),
            }, h(AgentAvatar, { profile: previewProfile, host, size: 28, preview: true })),
            h('button', {
              type: 'button',
              className: 'kode-avatar-rule-summary',
              'aria-expanded': expanded,
              onClick: () => setExpandedId(expanded ? null : rule.id),
            },
            h('span', { className: 'kode-rule-chips' },
              ...renderAgentPills(rule),
              h('span', { className: 'kode-rule-cross', 'aria-hidden': true }, '×'),
              ...renderModelPills(rule),
              isHit && h(SettingsTag, { tone: 'success' }, '试测命中'))),
            h('div', { className: 'kode-avatar-rule-actions' },
              h(FastSwitch, { checked: rule.enabled, disabled: rulesState.busy, label: '启用规则', onChange: checked => updateRule(rule.id, { enabled: checked }) }),
              h('button', {
                type: 'button',
                className: `kode-rule-icon-btn kode-rule-chevron${expanded ? ' is-open' : ''}`,
                'aria-expanded': expanded,
                'aria-label': expanded ? '收起规则详情' : '展开规则详情',
                onClick: () => setExpandedId(expanded ? null : rule.id),
              }, h(IconChevronDownOutlineRegular, { size: 14, 'aria-hidden': true })),
              typeof KodeIconButton === 'function'
                ? h(KodeIconButton, {
                  icon: IconTrashOutlineRegular,
                  label: '删除规则',
                  size: 'xs',
                  danger: true,
                  disabled: rulesState.busy,
                  className: 'kode-rule-icon-btn is-danger',
                  onClick: () => deleteRule(rule.id),
                })
                : h('button', {
                  type: 'button',
                  className: 'kode-rule-icon-btn is-danger',
                  disabled: rulesState.busy,
                  'aria-label': '删除规则',
                  title: '删除规则',
                  onClick: () => deleteRule(rule.id),
                }, h(IconTrashOutlineRegular, { size: 14, 'aria-hidden': true })))),
          expanded && h('div', { className: 'kode-avatar-rule-drawer' },
            h('div', { className: 'kode-rule-avatar-bar' },
              h(AgentAvatar, { profile: previewProfile, host, size: 36, preview: true }),
              h('div', { className: 'kode-rule-avatar-meta' },
                h('strong', null, artwork?.name ?? '默认图标'),
                h('span', { className: 'kode-config-note' }, artwork && (artwork.background || artwork.backgroundVideo) ? '已绑定头像与配套背景' : '可从头像库选择、导入动态背景或 AI 生成')),
              h('div', { className: 'kode-rule-avatar-btns' },
                h(Button, { size: 'sm', variant: 'outline', disabled: rulesState.busy, onClick: () => openRuleAvatarPicker(rule) }, '选择头像与背景'),
                rule.avatarId && h(Button, { size: 'sm', variant: 'ghost', disabled: rulesState.busy, onClick: () => updateRule(rule.id, { avatarId: null }) }, '重置默认图标'))),
            h('div', { className: 'kode-rule-selector' },
              h('div', { className: 'kode-rule-selector-head' },
                h('strong', null, '维度一 · Agent'),
                h('span', { className: 'kode-config-note' }, isAllAgents ? '当前匹配全部 CLI' : kodeT('已选 {count} 个 Agent', { count: rule.agents.length }))),
              h('div', { className: 'kode-rule-chip-picker' },
                h('button', { type: 'button', className: 'kode-rule-pick-chip is-wildcard', 'aria-pressed': isAllAgents, onClick: () => toggleAgent(rule, 'all') }, '全部 CLI'),
                ...agentOptions.map(agent => {
                  const pressed = !isAllAgents && (rule.agents ?? []).includes(agent.id)
                  return h('button', {
                    key: agent.id,
                    type: 'button',
                    className: 'kode-rule-pick-chip is-agent',
                    'aria-pressed': pressed,
                    onClick: () => toggleAgent(rule, agent.id),
                  }, agent.name, agent.origin !== 'builtin' && agent.type !== 'dsh' && h(SettingsTag, { tone: 'custom' }, '自定义'))
                }))),
            h('div', { className: 'kode-rule-selector' },
              h('div', { className: 'kode-rule-selector-head' },
                h('strong', null, '维度二 · 模型'),
                h('span', { className: 'kode-config-note' }, '无编号/无日期家族，自动忽略 tclaude-、tcodex/、[272k]、(high) 与日期快照')),
              h('div', { className: 'kode-rule-chip-picker' },
                h('button', { type: 'button', className: 'kode-rule-pick-chip is-wildcard', 'aria-pressed': isAllModels, onClick: () => toggleFamily(rule, 'all') }, '全部模型')),
              h('div', { className: 'kode-rule-family-grid' },
                ...AVATAR_RULE_FAMILY_GROUPS.map(group =>
                  h('div', { key: group.vendor, className: 'kode-rule-family-group' },
                    h('span', { className: 'kode-rule-family-label' }, group.vendor),
                    h('div', { className: 'kode-rule-chip-picker' },
                      ...group.items.map(item => {
                        const pressed = !isAllModels && (rule.models?.families ?? []).includes(item.id)
                        return h('button', {
                          key: item.id,
                          type: 'button',
                          className: 'kode-rule-pick-chip is-model',
                          'aria-pressed': pressed,
                          onClick: () => toggleFamily(rule, item.id),
                        }, h('code', null, item.label))
                      }))))),
              h('div', { className: 'kode-rule-custom-bar' },
                h('span', { className: 'kode-rule-custom-label' }, '自定义模型规则'),
                ...(rule.models?.custom ?? []).map((entry, idx) =>
                  h('span', { key: `${entry.mode}:${entry.value}:${idx}`, className: 'kode-rule-custom-tag' },
                    h('span', null, `${kodeT(avatarRuleCustomModeLabel(entry.mode))}:${entry.value}`),
                    h('button', { type: 'button', 'aria-label': '移除自定义条件', onClick: () => removeCustomPattern(rule, idx) }, '×'))),
                h(KodeSelect, {
                  label: '自定义匹配方式',
                  showLabel: false,
                  variant: 'pill',
                  size: 'sm',
                  align: 'start',
                  triggerClassName: 'kode-rule-select',
                  value: draft.mode,
                  options: AVATAR_RULE_CUSTOM_MODES,
                  onChange: mode => setDraftFor(rule.id, { mode }),
                }),
                h('input', {
                  type: 'text',
                  className: 'kode-rule-input',
                  'aria-label': '自定义模型关键字或 ID',
                  placeholder: '如 kimi / qwen3-coder / 完整模型 ID',
                  value: draft.value,
                  onChange: event => setDraftFor(rule.id, { value: event.target.value }),
                  onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addCustomPattern(rule) } },
                }),
                h(Button, { size: 'sm', variant: 'outline', disabled: !draft.value.trim(), onClick: () => addCustomPattern(rule) }, '添加')))))
        })),
      h('div', { className: 'kode-settings-card kode-settings-card-padded kode-avatar-sandbox' },
        h('div', { className: 'kode-avatar-sandbox-head' },
          h('strong', null, '实时试匹配测试'),
          h(SettingsTag, { tone: 'info' }, 'Agent × 无编号模型')),
        h('div', { className: 'kode-avatar-sandbox-inputs' },
          h(KodeSelect, {
            label: '试测 Agent',
            showLabel: false,
            variant: 'pill',
            size: 'sm',
            align: 'start',
            triggerClassName: 'kode-rule-select',
            value: effectiveTesterAgent,
            options: agentOptions.map(agent => ({ value: agent.id, label: agent.name })),
            onChange: agentId => setTesterAgentId(agentId),
          }),
          h('input', {
            type: 'text',
            className: 'kode-rule-input',
            'aria-label': '试测模型字符串',
            placeholder: '输入任意模型字符串，如 tclaude-opus-4.6[1m]',
            value: testerModel,
            onChange: event => setTesterModel(event.target.value),
          })),
        h('div', { className: 'kode-avatar-sandbox-samples' },
          ...AVATAR_RULE_SANDBOX_SAMPLES.map((sample, idx) =>
            h('button', {
              key: idx,
              type: 'button',
              className: `kode-rule-sample-btn${sample.model === testerModel ? ' is-active' : ''}`,
              onClick: () => {
                if (agentMap.has(sample.agentId)) setTesterAgentId(sample.agentId)
                setTesterModel(sample.model)
              },
            }, sample.model))),
        h('div', { className: 'kode-avatar-sandbox-trace' },
          h('span', { className: 'kode-config-note' }, '归一化家族：'),
          ...sandboxEval.norm.stripped.map((item, idx) => h('span', { key: `s:${idx}`, className: 'kode-norm-stripped' }, item.text)),
          ...(sandboxEval.norm.families.length
            ? sandboxEval.norm.families.map(family => h('span', { key: `f:${family}`, className: 'kode-norm-family' }, family))
            : [h('span', { key: 'none', className: 'kode-config-note' }, sandboxEval.norm.versionless || sandboxEval.norm.clean || '无')])),
        h('div', { className: `kode-avatar-sandbox-result${sandboxEval.winner ? ' is-hit' : ' is-fallback'}` },
          h(AgentAvatar, { profile: sandboxPreviewProfile, host, size: 32, preview: true }),
          h('div', { className: 'kode-avatar-sandbox-copy' },
            h('strong', null, sandboxEval.winner
              ? kodeT('命中第 #{index} 条规则', { index: sandboxEval.winner.index + 1 })
              : '未命中规则 → 回退默认图标'),
            h('span', { className: 'kode-config-note' }, sandboxEval.winner
              ? `${sandboxMatchDetail} → ${winnerArtwork?.name ?? kodeT('默认图标')}`
              : '可新增规则或为上方规则补充对应模型家族与自定义关键字。')))))
  }
