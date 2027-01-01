  const WORKTREES_COLLAPSED_KEY = 'kode.dsh.worktreesCollapsed'
  let worktreesCollapsed = (() => {
    try { return typeof localStorage !== 'undefined' && localStorage.getItem(WORKTREES_COLLAPSED_KEY) === '1' } catch { return false }
  })()
  const worktreesCollapseListeners = new Set()
  const worktreesCollapseStore = {
    subscribe: fn => { worktreesCollapseListeners.add(fn); return () => worktreesCollapseListeners.delete(fn) },
    getSnapshot: () => worktreesCollapsed,
  }
  function setWorktreesCollapsed(next) {
    worktreesCollapsed = Boolean(next)
    try { localStorage?.setItem(WORKTREES_COLLAPSED_KEY, worktreesCollapsed ? '1' : '0') } catch { /* ignore */ }
    for (const listener of worktreesCollapseListeners) listener()
  }
  function useWorktreesCollapsed() {
    return useSyncExternalStore(worktreesCollapseStore.subscribe, worktreesCollapseStore.getSnapshot)
  }
  function openWorktreesManagement(repoPath = null) {
    requestedWorktreeRepo = repoPath ?? null
    openWorktreesPage?.(repoPath)
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('kode-worktrees-navigate'))
    }
  }
  function shortenWorktreePath(value) {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    return raw
      .replace(/^\/private\/(tmp|var)\//, '/$1/')
      .replace(/^(\/Users\/[^/]+|\/home\/[^/]+)(?=\/|$)/, '~')
  }
  function worktreeBranchLabel(wt) {
    return wt?.branch || (wt?.head ? wt.head.slice(0, 8) : (String(wt?.path ?? '').split('/').filter(Boolean).pop() || '游离分支'))
  }
  // What kept a cleanup from taking a worktree, in the bridge's reason codes.
  const WORKTREE_SKIP_REASONS = {
    dirty: '有未提交改动',
    unpushed: '有未推送的提交',
    session_online: '会话仍在运行',
    locked: '被其它工具锁定',
    primary: '是主目录',
    has_children: '存在未清理的子工作树',
    not_found: '目录或记录不存在',
  }
  const WORKTREE_REPO_ERROR_CODES = new Set([
    'invalid_path',
    'invalid_repo',
    'corrupt_repo',
    'repo_invalid',
    'repo_corrupt',
    'repo_unreadable',
    'repo_error',
    'repo_failed',
    'unreadable_repo',
    'open_failed',
    'inspect_failed',
    'prune_failed',
  ])
  const WORKTREE_REPO_ERROR_PREFIXES = [
    'invalid_path:',
    'invalid_repo:',
    'corrupt_repo:',
    'repo_invalid:',
    'repo_corrupt:',
    'repo_unreadable:',
    'repo_error:',
    'repo_failed:',
    'open_failed:',
    'inspect_failed:',
    'prune_failed:',
  ]
  function worktreeSkipTarget(row) {
    return String(row?.repo_path ?? row?.repoPath ?? row?.path ?? '').trim()
  }
  function isRepoLevelSkip(row) {
    if (!row || typeof row !== 'object') return false
    if (row.repo_path || row.repoPath) return true
    const code = String(row.reason ?? '').trim()
    if (WORKTREE_REPO_ERROR_CODES.has(code)) return true
    if (WORKTREE_REPO_ERROR_PREFIXES.some(prefix => code.startsWith(prefix))) return true
    return Boolean(
      (row.message || row.error)
      && !WORKTREE_SKIP_REASONS[code]
      && code !== 'ignored_files'
      && !code.startsWith('not_merged:')
      && !code.startsWith('removal_failed:'),
    )
  }
  function worktreeSkipLabel(reasonOrRow, messageOverride = '') {
    const row = reasonOrRow && typeof reasonOrRow === 'object' ? reasonOrRow : null
    const code = String(row ? (row.reason ?? '') : (reasonOrRow ?? '')).trim()
    const message = String(row ? (row.message ?? row.error ?? messageOverride ?? '') : (messageOverride ?? '')).trim()
    if (code === 'ignored_files') return kodeT('含未追踪或被忽略的文件')
    if (code.startsWith('not_merged:')) return kodeT('尚未合入默认分支')
    if (code.startsWith('removal_failed:')) {
      const detail = code.slice('removal_failed:'.length).trim() || message
      return detail ? kodeT('移除目录失败：{detail}', { detail }) : kodeT('移除目录失败')
    }
    if (code.startsWith('ignored_files_check_failed:')) {
      const detail = code.slice('ignored_files_check_failed:'.length).trim() || message
      return detail ? kodeT('检查忽略文件失败：{detail}', { detail }) : kodeT('检查忽略文件失败')
    }
    if (WORKTREE_SKIP_REASONS[code]) return kodeT(WORKTREE_SKIP_REASONS[code])
    const matchedPrefix = WORKTREE_REPO_ERROR_PREFIXES.find(prefix => code.startsWith(prefix))
    if (matchedPrefix || WORKTREE_REPO_ERROR_CODES.has(code)) {
      const detail = (matchedPrefix ? code.slice(matchedPrefix.length).trim() : '') || message
      return detail ? kodeT('仓库异常：{detail}', { detail }) : kodeT('仓库异常或路径无效')
    }
    if (message) {
      return row?.repo_path || row?.repoPath ? kodeT('仓库异常：{detail}', { detail: message }) : message
    }
    if (code) {
      return row?.repo_path || row?.repoPath ? kodeT('仓库异常：{detail}', { detail: code }) : code
    }
    return kodeT('未满足安全清理条件')
  }
  function summarizeWorktreeSkips(skipped) {
    const counts = new Map()
    const specific = []
    for (const row of Array.isArray(skipped) ? skipped : []) {
      const label = worktreeSkipLabel(row)
      if (isRepoLevelSkip(row)) {
        const target = shortenWorktreePath(worktreeSkipTarget(row))
        specific.push(target ? `${target}（${label}）` : label)
      } else {
        counts.set(label, (counts.get(label) ?? 0) + 1)
      }
    }
    return [
      ...[...counts].map(([label, count]) => kodeT('{label} {n} 个', { label, n: count })),
      ...specific,
    ].join('，')
  }
  // Settled worktrees a cleanup pass held back for nothing but ignored files.
  function countIgnoredSkips(skipped) {
    return (Array.isArray(skipped) ? skipped : []).filter(row => row?.reason === 'ignored_files').length
  }
  function countCleanupDone(res) {
    const removed = Array.isArray(res?.removed) ? res.removed.length : (Array.isArray(res?.cleaned) ? res.cleaned.length : 0)
    const pruned = Array.isArray(res?.pruned) ? res.pruned.length : res?.pruned ? 1 : 0
    return removed + pruned
  }
  function findSkippedRepoPath(skipped, models) {
    for (const row of Array.isArray(skipped) ? skipped : []) {
      const target = normWorktreePath(worktreeSkipTarget(row))
      if (!target) continue
      const matched = (models ?? []).find(item => (
        normWorktreePath(item.repo?.primary_path) === target
        || item.nonPrimary.some(wt => normWorktreePath(wt.path) === target)
      ))
      if (matched?.repo?.primary_path) return matched.repo.primary_path
    }
    return null
  }
  // A cleanup's outcome in full: what went, and what stayed behind and why.
  function describeCleanupResult(res, discardIgnored = false) {
    const done = countCleanupDone(res)
    const skipped = Array.isArray(res?.skipped) ? res.skipped : []
    let summary
    if (discardIgnored && done > 0) summary = kodeT('已强制清理 {n} 个已同步的工作树（连同其中被忽略的文件）', { n: done })
    else if (done > 0) summary = kodeT('已清理 {n} 个已同步或失效的工作树', { n: done })
    else if (discardIgnored) summary = kodeT('当前没有被忽略文件拦下的可清理工作树')
    else summary = kodeT('当前没有满足安全自动清理条件的工作树')
    return skipped.length > 0 ? kodeT('{summary}；跳过 {n} 个：{reasons}', { summary, n: skipped.length, reasons: summarizeWorktreeSkips(skipped) }) : summary
  }
  function describeSidebarCleanupSkip(res) {
    const skipped = Array.isArray(res?.skipped) ? res.skipped : []
    const ignored = countIgnoredSkips(skipped)
    const done = countCleanupDone(res)
    if (ignored > 0 && ignored === skipped.length && done === 0) {
      return kodeT('有 {n} 个工作树因含被忽略文件未删除，请在管理页确认强制清理。', { n: ignored })
    }
    const base = describeCleanupResult(res, false)
    if (ignored > 0) {
      return kodeT('{summary}（含 {n} 个被忽略文件拦下的工作树，可在管理页确认强制清理）', { summary: base, n: ignored })
    }
    return base
  }
  function describeWorktreeOverview(wt) {
    if (!wt) {
      return { key: 'idle', label: '空闲', tone: 'neutral', dot: 'idle', sidebarHint: '', detail: '', priority: 3 }
    }
    const online = Boolean(wt.session_online || wt.lifecycle === 'running')
    if (wt.prunable || wt.lifecycle === 'prunable') {
      return {
        key: 'prunable',
        label: '失效残留',
        tone: 'danger',
        dot: 'danger',
        sidebarHint: '失效',
        detail: '本地目录已被删除，可安全清理 Git 记录',
        priority: 3,
      }
    }
    if (isWorktreeMerged(wt)) {
      const squash = isWorktreeSquashMerged(wt)
      if (wt.primary_synced) {
        return {
          key: 'synced',
          label: '已同步',
          tone: 'success',
          dot: 'success',
          sidebarHint: wt.cleanable ? '可清理' : '已同步',
          detail: wt.cleanable ? '已合入默认分支并同步，可安全移除' : '已合入默认分支并同步到主目录',
          priority: 4,
        }
      }
      if (wt.merge_policy === 'mr_only') {
        return {
          key: 'merged',
          label: '已合入',
          tone: 'success',
          dot: 'success',
          sidebarHint: '已合入',
          detail: squash ? 'Squash 合入远端（不自动合回主目录）' : '已合入远端（不自动合回主目录）',
          priority: 2,
        }
      }
      return {
        key: 'unsynced',
        label: '已合入 · 待同步',
        tone: 'warning',
        dot: 'warning',
        sidebarHint: '待同步',
        detail: squash ? 'Squash 合入，同步主目录后即可清理' : '已合入基线分支，待同步回主目录',
        priority: 1,
      }
    }
    if ((wt.ahead_of_base ?? 0) > 0) {
      const ahead = wt.ahead_of_base
      const base = wt.base_branch || '默认分支'
      const dirtyText = wt.dirty ? ` · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_count }) : kodeT('含未提交改动')}` : ''
      return {
        key: 'ahead',
        label: kodeT('未合入 +{n}', { n: ahead }),
        tone: 'info',
        dot: online ? 'running' : 'info',
        sidebarHint: online ? '运行中' : `+${ahead}`,
        detail: kodeT('领先 {base} {n} 个提交', { base, n: ahead }) + dirtyText,
        priority: 0,
      }
    }
    if (wt.dirty) {
      const countLabel = wt.dirty_count > 0 ? kodeT('未提交 {n}', { n: wt.dirty_count }) : '未提交改动'
      return {
        key: 'dirty',
        label: countLabel,
        tone: 'warning',
        dot: online ? 'running' : 'warning',
        sidebarHint: online ? '运行中' : '有改动',
        detail: wt.dirty_count > 0 ? kodeT('工作区有 {n} 个未提交文件', { n: wt.dirty_count }) : '工作区有未提交改动',
        priority: 0,
      }
    }
    if (online) {
      return {
        key: 'running',
        label: '运行中',
        tone: 'active',
        dot: 'running',
        sidebarHint: '运行中',
        detail: '关联会话正在运行',
        priority: 0,
      }
    }
    if (wt.cleanable) {
      return {
        key: 'cleanable',
        label: '可清理',
        tone: 'neutral',
        dot: 'idle',
        sidebarHint: '可清理',
        detail: '无未合入提交且工作区干净，可安全移除',
        priority: 4,
      }
    }
    return {
      key: 'idle',
      label: '空闲就绪',
      tone: 'neutral',
      dot: 'idle',
      sidebarHint: '',
      detail: kodeT('基于 {base}，暂无新增提交', { base: wt.base_branch || '默认分支' }),
      priority: 2,
    }
  }
  function sortWorktreesForDisplay(list) {
    return [...list].sort((a, b) => {
      const pa = describeWorktreeOverview(a).priority
      const pb = describeWorktreeOverview(b).priority
      if (pa !== pb) return pa - pb
      const onlineDiff = Number(Boolean(b.session_online)) - Number(Boolean(a.session_online))
      if (onlineDiff !== 0) return onlineDiff
      return worktreeBranchLabel(a).localeCompare(worktreeBranchLabel(b))
    })
  }
  function resolveRepositoryModels(ledger, workspaces) {
    const repos = ledger?.repositories ?? []
    const wsByPath = new Map()
    for (const ws of workspaces ?? []) {
      const norm = normWorktreePath(ws.path)
      if (norm && !wsByPath.has(norm)) wsByPath.set(norm, ws)
    }
    return repos.map(repo => {
      const primaryNorm = normWorktreePath(repo.primary_path || repo.primary?.path)
      const workspace = wsByPath.get(primaryNorm) ?? null
      const rawTitle = workspace?.title === 'default-workspace'
        ? '默认工作区'
        : (workspace?.title || String(repo.primary_path ?? '').split('/').filter(Boolean).pop() || '项目')
      const nonPrimary = sortWorktreesForDisplay((repo.worktrees ?? []).filter(wt => !wt.is_primary))
      const drifted = Boolean(repo.primary?.branch_drifted)
      const unsyncedCount = repo.primary?.unsynced_merged_count ?? 0
      const cleanableCount = nonPrimary.filter(wt => wt.cleanable || wt.prunable).length
      const activeCount = nonPrimary.filter(wt => {
        const key = describeWorktreeOverview(wt).key
        return key === 'running' || key === 'ahead' || key === 'dirty' || key === 'unsynced' || Boolean(wt.session_online)
      }).length
      const hasRunning = nonPrimary.some(wt => Boolean(wt.session_online || wt.lifecycle === 'running'))
      const hasAttention = drifted
        || unsyncedCount > 0
        || cleanableCount > 0
        || nonPrimary.some(wt => wt.orphan_attention || wt.prunable || wt.is_ephemeral_tmp || isEphemeralTmpPath(wt.path))
      return {
        repo,
        workspace,
        title: rawTitle,
        nonPrimary,
        drifted,
        unsyncedCount,
        cleanableCount,
        activeCount,
        hasRunning,
        hasAttention,
      }
    })
  }
  // Hide internal bare git stores (e.g. ~/.local/share/kode/git-store.git) that
  // have no registered workspace from the sidebar tree while keeping them visible
  // in the management page for inspection and cleanup.
  function isInternalBareStoreModel(item) {
    if (!item || item.workspace) return false
    const primaryPath = normWorktreePath(item.repo?.primary_path || item.repo?.primary?.path)
    if (!primaryPath) return false
    const commonDir = normWorktreePath(item.repo?.common_dir)
    return /\.git$/i.test(primaryPath) || Boolean(commonDir && commonDir === primaryPath)
  }
  function resolveCreateWorktreeCandidates(models, catalogWorkspaces, worktreeParents = {}) {
    const candidates = []
    const seenIds = new Set()
    const seenPaths = new Set()
    const nonPrimaryPaths = new Set()
    for (const item of models ?? []) {
      for (const wt of item.nonPrimary ?? []) {
        const norm = normWorktreePath(wt?.path)
        if (norm) nonPrimaryPaths.add(norm)
      }
    }
    const add = (ws, fallbackTitle, fallbackPath) => {
      if (!ws?.workspaceId) return
      const path = ws.path || fallbackPath || ''
      const norm = normWorktreePath(path)
      if (seenIds.has(ws.workspaceId) || (norm && seenPaths.has(norm))) return
      seenIds.add(ws.workspaceId)
      if (norm) seenPaths.add(norm)
      const title = ws.title === 'default-workspace'
        ? kodeT('默认工作区')
        : (ws.title || fallbackTitle || String(path).split('/').filter(Boolean).pop() || kodeT('项目'))
      candidates.push({ workspaceId: ws.workspaceId, title, path })
    }
    for (const item of models ?? []) {
      if (isInternalBareStoreModel(item)) continue
      if (item.workspace?.workspaceId) add(item.workspace, item.title, item.repo?.primary_path)
    }
    const groupedCatalog = typeof groupProjectWorkspaces === 'function'
      ? groupProjectWorkspaces(catalogWorkspaces ?? [], worktreeParents)
      : (catalogWorkspaces ?? [])
    for (const ws of groupedCatalog) {
      if (!ws?.workspaceId || !ws?.path) continue
      const norm = normWorktreePath(ws.path)
      if (norm && nonPrimaryPaths.has(norm)) continue
      add(ws)
    }
    return candidates
  }
  function describeRepoNestDot(item) {
    if (item.hasRunning) return { tone: 'running', title: '有运行中会话' }
    if (item.drifted) return { tone: 'warning', title: '主目录偏离默认分支' }
    if (item.unsyncedCount > 0) return { tone: 'warning', title: '有已合入分支待同步回主目录' }
    if (item.cleanableCount > 0) return { tone: 'warning', title: kodeT('{n} 项可清理', { n: item.cleanableCount }) }
    if (item.hasAttention) return { tone: 'warning', title: '存在待处理的 Worktree' }
    return null
  }
  const EMPTY_WORKSPACES_SNAPSHOT = Object.freeze({ items: Object.freeze([]) })
  const EMPTY_SESSIONS_SNAPSHOT = Object.freeze({ byId: Object.freeze({}) })
  const NOOP_STORE_SUBSCRIBE = () => () => {}

  function useCatalogWorkspacesForHost(host, hostsData, workspacesProp, activeHostOverride) {
    const wsStore = (workspacesProp ?? (typeof avatarContext !== 'undefined' ? avatarContext?.get?.('workspaces') : undefined))?.list
    const subscribe = useCallback(fn => (wsStore ? wsStore.subscribe(fn) : NOOP_STORE_SUBSCRIBE()), [wsStore])
    const getSnapshot = useCallback(() => (wsStore ? wsStore.getSnapshot() : EMPTY_WORKSPACES_SNAPSHOT), [wsStore])
    const nativeItems = useSyncExternalStore(subscribe, getSnapshot)?.items ?? []
    const hostEntry = (hostsData?.hosts ?? []).find(row => row.id === host)
    const hostItems = (hostEntry?.workspaces ?? []).map(row => ({
      workspaceId: row.id ?? row.workspaceId,
      title: row.title,
      path: row.path,
    }))
    const activeHost = activeHostOverride ?? (hostsData?.current ?? 'local')
    return host === activeHost && nativeItems.length ? nativeItems : hostItems
  }
  function collectWorktreeWatchedSessionIds(ledger, host) {
    if (!Array.isArray(ledger?.repositories) || !ledger.repositories.length) return []
    const ids = new Set()
    const qualify = host && host !== 'local' && typeof foreignId === 'function'
    for (let i = 0; i < ledger.repositories.length; i++) {
      const repo = ledger.repositories[i]
      const worktrees = repo?.worktrees
      if (!Array.isArray(worktrees)) continue
      for (let j = 0; j < worktrees.length; j++) {
        const ownerId = worktrees[j]?.owner_session_id
        if (!ownerId) continue
        ids.add(ownerId)
        if (qualify) ids.add(foreignId(host, ownerId))
      }
    }
    return [...ids].sort()
  }
  function useSessionCatalogById(sessionsProp, options) {
    const enabled = options?.enabled !== false
    const watchedIds = Array.isArray(options?.watchedIds) ? options.watchedIds : null
    const watchedKey = watchedIds ? watchedIds.join('\0') : null
    const shouldSubscribe = enabled && (watchedIds === null || watchedIds.length > 0)
    const rawCatalog = (sessionsProp ?? (typeof avatarContext !== 'undefined' ? avatarContext?.sessions : undefined))?.list
    const catalogKey = typeof cordisKey === 'function'
      ? cordisKey(rawCatalog)
      : (typeof Symbol === 'function' && rawCatalog && typeof rawCatalog === 'object' ? (rawCatalog[Symbol.for('cordis.original')] ?? rawCatalog) : rawCatalog)
    const catalogRef = useRef(rawCatalog)
    catalogRef.current = rawCatalog
    const watchedRef = useRef({ watchedIds, watchedKey })
    watchedRef.current = { watchedIds, watchedKey }
    const cacheRef = useRef(null)
    const subscribe = useCallback(
      fn => (shouldSubscribe && catalogKey && catalogRef.current?.subscribe ? catalogRef.current.subscribe(fn) : NOOP_STORE_SUBSCRIBE()),
      [shouldSubscribe, catalogKey],
    )
    const getSnapshot = useCallback(() => {
      if (!shouldSubscribe || !catalogKey) return EMPTY_SESSIONS_SNAPSHOT.byId
      const byId = catalogRef.current?.getSnapshot?.()?.byId
      if (!byId || typeof byId !== 'object') return EMPTY_SESSIONS_SNAPSHOT.byId
      const { watchedIds: ids, watchedKey: wKey } = watchedRef.current
      if (ids !== null) {
        let sig = wKey
        let matched = null
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i]
          const present = Boolean(byId[id])
          sig += present ? '\x011' : '\x010'
          if (present) (matched ??= {})[id] = true
        }
        const resolved = matched ?? EMPTY_SESSIONS_SNAPSHOT.byId
        const prev = cacheRef.current
        if (prev && prev.sig === sig) return prev.value
        cacheRef.current = { sig, value: resolved }
        return resolved
      }
      const prev = cacheRef.current
      if (prev && prev.byId === byId) return prev.value
      const keys = Object.keys(byId)
      if (!keys.length) return EMPTY_SESSIONS_SNAPSHOT.byId
      if (prev && prev.keyCount === keys.length) {
        let allPresent = true
        for (let i = 0; i < keys.length; i++) {
          if (!Object.hasOwn(prev.value, keys[i])) { allPresent = false; break }
        }
        if (allPresent) {
          prev.byId = byId
          return prev.value
        }
      }
      const presence = {}
      for (let i = 0; i < keys.length; i++) {
        if (byId[keys[i]]) presence[keys[i]] = true
      }
      cacheRef.current = { byId, keyCount: keys.length, value: presence }
      return presence
    }, [shouldSubscribe, catalogKey])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  function WorktreesNest({ collapsed, loaded, ledger, models, host, sessionsById, openSession, onMutated }) {
    const [expandedRepos, setExpandedRepos] = useState(() => new Map())
    const [busyRowKey, setBusyRowKey] = useState('')
    if (collapsed) return null
    if (!loaded && !ledger?.repositories?.length) {
      return h('div', { className: 'kode-worktrees-nest-body' },
        h('div', { className: 'kode-wt-nest-empty' }, '正在读取 Worktree…'))
    }
    const visibleModels = models.filter(item => !isInternalBareStoreModel(item))
    const withWorktrees = visibleModels.filter(item => item.nonPrimary.length > 0)
    const driftedOnlyCount = visibleModels.filter(item => item.nonPrimary.length === 0 && (item.drifted || item.unsyncedCount > 0)).length
    const defaultRepoExpanded = item => withWorktrees.length === 1 && item.nonPrimary.length <= 3
    const isRepoExpanded = item => {
      if (expandedRepos.has(item.repo.primary_path)) return expandedRepos.get(item.repo.primary_path)
      return defaultRepoExpanded(item)
    }
    const toggleRepo = primaryPath => {
      setExpandedRepos(prev => {
        const next = new Map(prev)
        const model = withWorktrees.find(row => row.repo.primary_path === primaryPath)
        const current = next.has(primaryPath) ? next.get(primaryPath) : (model ? defaultRepoExpanded(model) : false)
        next.set(primaryPath, !current)
        return next
      })
    }
    const runQuickAction = async (key, body) => {
      if (busyRowKey) return
      setBusyRowKey(key)
      try {
        const res = await runWorktreeAction(body, host)
        const skipped = Array.isArray(res?.skipped) ? res.skipped : []
        if (body.action === 'sync-primary' && res?.synced === false) {
          onMutated?.({
            tone: 'warning',
            text: res.reason || kodeT('主目录暂未满足快进同步条件。'),
            repoPath: body.repo_path ?? null,
          })
        } else if (body.action === 'cleanup' && skipped.length > 0) {
          onMutated?.({
            tone: 'warning',
            text: describeSidebarCleanupSkip(res),
            repoPath: body.repo_path ?? null,
            skipped,
          })
        } else {
          onMutated?.(null)
        }
      } catch (err) {
        onMutated?.({
          tone: 'error',
          text: err?.message || kodeT('操作失败'),
          repoPath: body.repo_path ?? null,
        })
      } finally {
        setBusyRowKey('')
      }
    }
    const repoStatusAttr = item => {
      if (item.drifted || item.unsyncedCount > 0 || item.cleanableCount > 0 || item.hasAttention) return 'awaiting'
      if (item.hasRunning) return 'ongoing'
      return item.nonPrimary.length > 0 ? 'done' : ''
    }
    return h('div', { className: 'kode-worktrees-nest-body kode-wt-tree', role: 'tree', 'aria-label': 'Worktree 项目树' },
      !withWorktrees.length && h('div', { className: 'kode-wt-nest-empty' },
        driftedOnlyCount > 0 ? kodeT('{n} 个主目录待同步', { n: driftedOnlyCount }) : '暂无独立 Worktree'),
      ...withWorktrees.map(item => {
        const open = isRepoExpanded(item)
        const previewRows = item.nonPrimary.slice(0, 6)
        const hiddenCount = item.nonPrimary.length - previewRows.length
        const statusDot = describeRepoNestDot(item)
        const wsStatus = repoStatusAttr(item)
        const repoPath = item.repo.primary_path
        const syncKey = `sync:${repoPath}`
        const cleanKey = `clean:${repoPath}`
        return h('div', { key: repoPath, className: 'kode-wt-tree-group' },
          h('div', {
            role: 'treeitem',
            tabIndex: 0,
            'aria-level': 1,
            'aria-expanded': open,
            className: 'kode-wt-tree-parent',
            title: `${shortenWorktreePath(repoPath)}（共 ${item.nonPrimary.length} 个独立 Worktree）`,
            onClick: event => {
              if (event?.target?.closest?.('.kode-wt-row-trailing-actions, button')) return
              event?.stopPropagation?.()
              toggleRepo(repoPath)
            },
            onKeyDown: event => {
              if (event?.key !== 'Enter' && event?.key !== ' ') return
              event.preventDefault?.()
              event.stopPropagation?.()
              toggleRepo(repoPath)
            },
          },
            h('span', { className: 'kode-wt-folder-seat', 'aria-hidden': true },
              h('span', { className: 'glyph-folder' },
                open ? h(IconFolderOpenRegular, { size: 16 }) : h(IconFolderCloseRegular, { size: 16 })),
              h('span', { className: 'glyph-caret' }, h(IconChevronDownOutlineRegular, { size: 13 })),
              wsStatus && h('span', {
                className: 'kode-workspace-status',
                'data-status': wsStatus,
                title: statusDot?.title || undefined,
              })),
            h('span', { className: 'kode-wt-tree-title-wrap' },
              h('span', { className: 'kode-wt-tree-title' }, item.title),
              item.drifted && h('span', { className: 'kode-wt-tree-subtag is-warn' }, '偏离')),
            h('span', { className: 'kode-wt-row-trailing-rest' }, String(item.nonPrimary.length)),
            h('span', { className: 'kode-wt-row-trailing-actions', onMouseDown: event => event.stopPropagation() },
              item.drifted && h('button', {
                type: 'button',
                className: 'kode-wt-row-icon-btn',
                title: '同步主目录分支',
                'aria-label': kodeT('同步 {name} 主目录', { name: item.title }),
                disabled: busyRowKey === syncKey,
                onClick: event => {
                  event.stopPropagation()
                  void runQuickAction(syncKey, { action: 'sync-primary', repo_path: repoPath })
                },
              }, h(IconRefreshOutlineRegular, { size: 13 })),
              item.cleanableCount > 0 && h('button', {
                type: 'button',
                className: 'kode-wt-row-icon-btn is-danger',
                title: kodeT('清理 {n} 项已合入 Worktree', { n: item.cleanableCount }),
                'aria-label': kodeT('清理 {name} 已合入 Worktree', { name: item.title }),
                disabled: busyRowKey === cleanKey,
                onClick: event => {
                  event.stopPropagation()
                  void runQuickAction(cleanKey, { action: 'cleanup', repo_path: repoPath })
                },
              }, h(IconTrashOutlineRegular, { size: 13 })),
              h('button', {
                type: 'button',
                className: 'kode-wt-row-icon-btn',
                title: '在 Worktree 管理页查看',
                'aria-label': kodeT('管理 {name} Worktree', { name: item.title }),
                onClick: event => { event.stopPropagation(); openWorktreesManagement(repoPath) },
              }, h(IconChecklistOutlineRegular, { size: 13 })))),
          open && h('div', { className: 'kode-wt-tree-children', role: 'group' },
            ...previewRows.map(wt => {
              const branch = worktreeBranchLabel(wt)
              const overview = describeWorktreeOverview(wt)
              const targetSessionId = resolveWorktreeSessionTarget(wt.owner_session_id, host, sessionsById)
              const tooltip = `${branch}${wt.base_branch && wt.base_branch !== branch ? ` → ${wt.base_branch}` : ''}\n${shortenWorktreePath(wt.path)}${overview.detail ? `\n${overview.detail}` : ''}`
              const singleKey = `single:${wt.path}`
              return h('div', {
                key: wt.path,
                role: 'treeitem',
                tabIndex: 0,
                'aria-level': 2,
                className: 'kode-wt-tree-child',
                title: tooltip,
                'aria-label': targetSessionId ? kodeT('打开会话 {name}', { name: branch }) : kodeT('查看 Worktree {name}', { name: branch }),
                onClick: event => {
                  if (event?.target?.closest?.('.kode-wt-row-trailing-actions, button')) return
                  event?.stopPropagation?.()
                  if (targetSessionId) void openSession?.(targetSessionId)
                  else openWorktreesManagement(repoPath)
                },
                onKeyDown: event => {
                  if (event?.key !== 'Enter' && event?.key !== ' ') return
                  event.preventDefault?.()
                  event.stopPropagation?.()
                  if (targetSessionId) void openSession?.(targetSessionId)
                  else openWorktreesManagement(repoPath)
                },
              },
                h('span', { className: 'kode-wt-child-seat', 'aria-hidden': true },
                  h(IconBranchOutlineRegular, { size: 14 }),
                  overview.dot && overview.key !== 'clean' && h('span', { className: 'kode-wt-child-dot', 'data-tone': overview.dot })),
                h('span', { className: 'kode-wt-tree-child-body' },
                  h('span', { className: 'kode-wt-tree-branch' }, branch)),
                overview.sidebarHint && overview.key !== 'clean' && h('span', { className: 'kode-wt-row-trailing-rest' },
                  h('span', { className: 'kode-wt-tree-hint', 'data-tone': overview.tone }, overview.sidebarHint)),
                h('span', { className: 'kode-wt-row-trailing-actions', onMouseDown: event => event.stopPropagation() },
                  targetSessionId && h('button', {
                    type: 'button',
                    className: 'kode-wt-row-icon-btn',
                    title: '进入关联会话',
                    'aria-label': kodeT('进入会话 {name}', { name: branch }),
                    onClick: event => { event.stopPropagation(); void openSession?.(targetSessionId) },
                  }, h(IconPlayOutlineRegular, { size: 12 })),
                  (wt.cleanable || wt.prunable) && h('button', {
                    type: 'button',
                    className: 'kode-wt-row-icon-btn is-danger',
                    title: '安全清理该 Worktree',
                    'aria-label': kodeT('安全清理 {name}', { name: branch }),
                    disabled: busyRowKey === singleKey,
                    onClick: event => {
                      event.stopPropagation()
                      void runQuickAction(singleKey, { action: 'cleanup', repo_path: repoPath, worktree_path: wt.path })
                    },
                  }, h(IconTrashOutlineRegular, { size: 12 })),
                  h('button', {
                    type: 'button',
                    className: 'kode-wt-row-icon-btn',
                    title: '打开 Worktree 管理页',
                    'aria-label': kodeT('查看 {name} 详情', { name: branch }),
                    onClick: event => { event.stopPropagation(); openWorktreesManagement(repoPath) },
                  }, h(IconChecklistOutlineRegular, { size: 12 }))))
            }),
            hiddenCount > 0 && h('button', {
              type: 'button',
              role: 'treeitem',
              className: 'kode-wt-tree-more',
              onClick: event => { event.stopPropagation(); openWorktreesManagement(repoPath) },
            }, kodeT('查看全部 {n} 个分支…', { n: item.nonPrimary.length }))))
      }))
  }
  const subscribeWorktreeTransport = fn => (
    typeof transport !== 'undefined' && typeof transport?.subscribe === 'function'
      ? transport.subscribe(fn)
      : NOOP_STORE_SUBSCRIBE()
  )
  function WorktreesSidebarSection({ wide = true, expandSidebar, isSolo = false, bindScrollerRef, openSession, sessions, workspaces } = {}) {
    const collapsed = useWorktreesCollapsed()
    const [cleaningAll, setCleaningAll] = useState(false)
    const [feedback, setFeedback] = useState(null)
    const [creatingWorkspace, setCreatingWorkspace] = useState(null)
    const feedbackSeq = useRef(0)
    const { data: hostsData } = useProjectHosts()
    const workspaceDir = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    // The sidebar Worktree section always represents this device's local repositories,
    // staying stable and functional even when an SSH session is open.
    const host = 'local'
    const getActiveHostSnapshot = useCallback(
      () => (typeof transport !== 'undefined' ? (transport?.getSnapshot?.()?.current ?? transport?.current ?? 'local') : (hostsData?.current ?? 'local')),
      [hostsData?.current],
    )
    const activeHost = useSyncExternalStore(subscribeWorktreeTransport, getActiveHostSnapshot)
    const { data: ledger, loaded } = useWorktreeLedgerState(host, { active: wide && !collapsed })
    const workspacesSvc = workspaces ?? (typeof avatarContext !== 'undefined' ? avatarContext?.get?.('workspaces') : undefined)
    const catalogSource = workspaceDir?.hosts?.length ? workspaceDir : hostsData
    const catalogWorkspaces = useCatalogWorkspacesForHost(host, catalogSource, workspacesSvc, activeHost)
    const sidebarWatchedSessionIds = useMemo(() => collectWorktreeWatchedSessionIds(ledger, host), [ledger, host])
    const rawSessionsById = useSessionCatalogById(sessions, {
      enabled: Boolean(wide && !collapsed && activeHost === host),
      watchedIds: sidebarWatchedSessionIds,
    })
    const sessionsById = activeHost === host ? rawSessionsById : EMPTY_SESSIONS_SNAPSHOT.byId
    const models = useMemo(() => resolveRepositoryModels(ledger, catalogWorkspaces), [ledger, catalogWorkspaces])
    const sidebarModels = useMemo(() => models.filter(item => !isInternalBareStoreModel(item)), [models])
    const worktreeParents = (catalogSource?.hosts ?? []).find(row => row.id === host)?.worktreeParents ?? {}
    const createCandidates = useMemo(() => resolveCreateWorktreeCandidates(models, catalogWorkspaces, worktreeParents), [models, catalogWorkspaces, worktreeParents])
    const canOpenCreateModal = activeHost === host && Boolean(workspacesSvc)
    const totalWorktrees = sidebarModels.reduce((sum, item) => sum + item.nonPrimary.length, 0)
    const cleanableCount = sidebarModels.reduce((sum, item) => sum + item.cleanableCount, 0)
    const attentionCount = sidebarModels.reduce((sum, item) => sum + item.cleanableCount + (item.drifted || item.unsyncedCount > 0 ? 1 : 0), 0)
    const hasRunning = sidebarModels.some(item => item.hasRunning)
    const attentionTitle = totalWorktrees > 0
      ? kodeT('{n} 个 Worktree，其中 {m} 项待同步或可清理', { n: totalWorktrees, m: attentionCount })
      : kodeT('{n} 个项目主目录待同步', { n: attentionCount })
    const collapsedActivityTone = attentionCount > 0 ? 'awaiting' : (hasRunning ? 'ongoing' : null)
    const collapseLabel = collapsed ? kodeT('展开 Worktree') : kodeT('折叠 Worktree')

    if (!wide) {
      const railTitle = attentionCount > 0 ? attentionTitle : (totalWorktrees > 0 ? kodeT('共 {n} 个独立 Worktree', { n: totalWorktrees }) : 'Worktree')
      return h('section', {
        className: 'kode-worktrees-section is-rail-compact',
        'data-kode-worktrees-section': '',
        'data-kode-section-key': 'worktrees',
        'aria-label': 'Worktree',
      },
        h('div', { className: 'kode-bots-rail-compact' },
          h('span', { className: 'kode-bots-rail-divider', 'aria-hidden': true }),
          h('button', {
            type: 'button',
            className: 'kode-bots-rail-hub kode-worktrees-rail-hub',
            title: railTitle,
            'aria-label': railTitle,
            onClick: () => {
              setWorktreesCollapsed(false)
              if (typeof expandSidebar === 'function') expandSidebar()
              else openWorktreesManagement()
            },
          },
            h(IconBranchOutlineRegular, { size: 17, 'aria-hidden': true }),
            totalWorktrees > 0 && h('span', { className: 'kode-bots-rail-hub-badge' },
              h('span', { className: 'kode-wt-nav-badge' }, totalWorktrees > 99 ? '99+' : String(totalWorktrees))),
            totalWorktrees === 0 && attentionCount > 0 && h('span', { className: 'kode-bots-rail-pending-dot', 'aria-hidden': true }))))
    }

    const reportFeedback = next => {
      if (!next) { setFeedback(null); return }
      const item = typeof next === 'string'
        ? { tone: 'error', text: next, repoPath: null }
        : next
      if (!item?.text) { setFeedback(null); return }
      const id = ++feedbackSeq.current
      setFeedback({
        id,
        tone: item.tone || 'warning',
        text: item.text,
        repoPath: item.repoPath ?? null,
        toastVisible: true,
      })
    }

    const handleCleanAll = async event => {
      event.stopPropagation()
      if (cleaningAll) return
      setCleaningAll(true)
      try {
        const res = await runWorktreeAction({ action: 'cleanup' }, host)
        const skipped = Array.isArray(res?.skipped) ? res.skipped : []
        if (skipped.length > 0) {
          const matchedRepo = findSkippedRepoPath(skipped, models)
          reportFeedback({ tone: 'warning', text: describeSidebarCleanupSkip(res), repoPath: matchedRepo })
        } else {
          reportFeedback(null)
        }
      } catch (err) {
        reportFeedback({ tone: 'error', text: err?.message || kodeT('清理 Worktree 失败。'), repoPath: null })
      } finally {
        setCleaningAll(false)
      }
    }

    const handleOpenCreate = event => {
      event?.stopPropagation?.()
      if (canOpenCreateModal && createCandidates.length > 0) {
        setCreatingWorkspace(createCandidates[0])
        return
      }
      openWorktreesManagement()
      reportFeedback({
        tone: 'warning',
        text: canOpenCreateModal
          ? kodeT('当前暂无可创建 Worktree 的项目，请先添加 Git 项目后再创建。')
          : kodeT('请先切换到目标执行主机后再新建 Worktree。'),
        repoPath: null,
      })
    }

    return h('section', {
      className: `kode-worktrees-section${isSolo ? ' is-solo' : ''}${collapsed ? ' is-collapsed' : ''}`,
      'data-kode-worktrees-section': '',
      'data-kode-section-key': 'worktrees',
      'aria-label': 'Worktree',
    },
      h('div', {
        className: 'kode-worktrees-section-header',
        'data-sidebar-worktrees-header': '',
        onClick: event => {
          if (event?.target?.closest?.('button, a, input, [data-kode-worktrees-header-actions]')) return
          if (typeof shouldSuppressSidebarSectionClick === 'function' && shouldSuppressSidebarSectionClick(event?.currentTarget)) return
          setWorktreesCollapsed(!worktreesCollapseStore.getSnapshot())
        },
      },
        h('span', { className: 'kode-worktrees-section-label' }, 'Worktree'),
        h('button', {
          type: 'button',
          className: 'kode-bots-header-button kode-worktrees-collapse-btn',
          title: collapseLabel,
          'aria-label': collapseLabel,
          'aria-expanded': !collapsed,
          onClick: event => { event.stopPropagation(); setWorktreesCollapsed(!worktreesCollapseStore.getSnapshot()) },
        }, h('span', { className: 'kode-worktrees-section-chevron', 'aria-hidden': true }, h(IconChevronDownOutlineRegular, { size: 15 }))),
        collapsed && (totalWorktrees > 0 || collapsedActivityTone) && h('span', { className: 'kode-worktrees-section-status' },
          totalWorktrees > 0 && h('span', {
            className: 'kode-wt-nav-badge',
            title: attentionCount > 0 ? attentionTitle : kodeT('共 {n} 个独立 Worktree', { n: totalWorktrees }),
          }, totalWorktrees > 99 ? '99+' : String(totalWorktrees)),
          collapsedActivityTone && h('span', {
            className: 'kode-wt-section-activity-dot',
            'data-status': collapsedActivityTone,
            title: attentionCount > 0 ? attentionTitle : '运行中的 Worktree',
          })),
        h('div', { className: 'kode-bots-header-actions kode-worktrees-header-actions', 'data-kode-worktrees-header-actions': '', onMouseDown: event => event.stopPropagation() },
          cleanableCount > 0 && h('button', {
            type: 'button',
            className: 'kode-bots-header-button kode-worktrees-clean-btn',
            title: kodeT('一键安全清理 {n} 个已同步 Worktree', { n: cleanableCount }),
            'aria-label': kodeT('一键清理 {n} 个 Worktree', { n: cleanableCount }),
            disabled: cleaningAll,
            onClick: handleCleanAll,
          },
            h(IconTrashOutlineRegular, { size: 14, 'aria-hidden': true }),
            h('span', { className: 'kode-wt-header-btn-dot', 'aria-hidden': true })),
          h('button', {
            type: 'button',
            className: 'kode-bots-header-button',
            title: '全部 Worktree',
            'aria-label': '全部 Worktree',
            onClick: event => { event.stopPropagation(); openWorktreesManagement() },
          }, h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
            h('rect', { x: 2.25, y: 2.5, width: 11.5, height: 4.5, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }),
            h('rect', { x: 2.25, y: 9, width: 11.5, height: 4.5, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }))),
          h('button', {
            type: 'button',
            className: 'kode-bots-header-button kode-worktrees-create-btn',
            title: '新建 Worktree',
            'aria-label': '新建 Worktree',
            onClick: handleOpenCreate,
          }, h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true })))),
      feedback && h('div', {
        className: 'kode-wt-sidebar-feedback',
        'data-tone': feedback.tone,
        role: feedback.tone === 'error' ? 'alert' : 'status',
      },
        h('span', { className: 'kode-wt-sidebar-feedback-text' }, feedback.text),
        h('div', { className: 'kode-wt-sidebar-feedback-actions' },
          h('button', {
            type: 'button',
            className: 'kode-wt-sidebar-feedback-link',
            onClick: event => {
              event.stopPropagation()
              const targetRepo = feedback.repoPath
              setFeedback(null)
              openWorktreesManagement(targetRepo)
            },
          }, '前往管理页'),
          h('button', {
            type: 'button',
            className: 'kode-wt-sidebar-feedback-dismiss',
            title: '关闭',
            'aria-label': '关闭',
            onClick: event => { event.stopPropagation(); setFeedback(null) },
          }, '×'))),
      feedback?.toastVisible && typeof Toast !== 'undefined' && h(Toast, {
        key: feedback.id,
        text: feedback.text,
        icon: h(IconWarningOutlineRegular),
        onDone: () => setFeedback(cur => cur?.id === feedback.id ? { ...cur, toastVisible: false } : cur),
      }),
      !collapsed && h('div', {
        ref: bindScrollerRef,
        className: 'kode-worktrees-section-body',
        'data-kode-worktrees-list-area': '',
      },
        h(WorktreesNest, {
          collapsed,
          loaded,
          ledger,
          models: sidebarModels,
          host,
          sessionsById,
          openSession,
          onMutated: reportFeedback,
        })),
      canOpenCreateModal && creatingWorkspace && h(WorktreeForm, {
        open: true,
        workspace: creatingWorkspace,
        workspaceOptions: createCandidates,
        onSelectWorkspace: setCreatingWorkspace,
        workspaces: workspacesSvc,
        onClose: () => setCreatingWorkspace(null),
        onCreated: async createdWorkspaceId => {
          setCreatingWorkspace(null)
          void refreshWorktreeLedger(host, { force: true })
          if (createdWorkspaceId) {
            closeKodePanel?.()
            await avatarContext?.get?.('uiWorkspace')?.openWorkspace?.(createdWorkspaceId)
          }
        },
      }))
  }
  // Asks before settled worktrees go together with their ignored files.
  function ForceCleanupBar({ count, busy, onCancel, onConfirm }) {
    return h('div', { className: 'kode-wt-confirm-bar' },
      h('span', { className: 'kode-wt-confirm-text' },
        kodeT('{n} 个已同步的工作树因含有被忽略的文件（如 node_modules、target 等构建产物）未清理。强制清理会连同这些文件一并删除，不影响未提交或未推送的工作。确认强制清理？', { n: count })),
      h('div', { className: 'kode-wt-confirm-actions' },
        h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: onCancel }, '取消'),
        h(Button, { size: 'sm', variant: 'primary', className: 'kode-delete', disabled: busy, onClick: onConfirm }, busy ? '清理中…' : kodeT('强制清理 ({n})', { n: count }))))
  }
  function WorktreeRepositorySection({
    model,
    rows,
    host,
    sessionsById,
    openSession,
    onCreateWorktree,
    defaultExpanded = true,
    highlighted = false,
  }) {
    const { repo, workspace, title, nonPrimary, drifted, unsyncedCount, cleanableCount } = model
    const [expanded, setExpanded] = useState(defaultExpanded)
    const [busyAction, setBusyAction] = useState('')
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [conflict, setConflict] = useState(null)
    const [confirmDiscardPath, setConfirmDiscardPath] = useState(null)
    // Worktrees the last pass held back only for ignored files.
    const [forcePrompt, setForcePrompt] = useState(0)
    useEffect(() => { if (highlighted) setExpanded(true) }, [highlighted])

    const isBareStore = isInternalBareStoreModel(model)
    const expectedBranch = repo.expected_branch || repo.default_branch || '默认分支'
    const primaryBranch = repo.primary?.branch || '游离 HEAD'
    const canSyncPrimary = !isBareStore && (
      drifted
      || unsyncedCount > 0
      || nonPrimary.some(wt => isWorktreeMerged(wt) && !wt.primary_synced && wt.merge_policy !== 'mr_only')
    )
    const canCleanup = cleanableCount > 0 || (repo.counts?.cleanable ?? 0) > 0 || (repo.counts?.prunable ?? 0) > 0

    const syncPrimary = async () => {
      setBusyAction('sync'); setError(''); setNotice(''); setConflict(null)
      try {
        const res = await runWorktreeAction({ action: 'sync-primary', repo_path: repo.primary_path }, host)
        if (res?.synced === false) {
          if (res.conflicting_dirty_files?.length) {
            setConflict({ message: res.reason || '主目录存在冲突脏文件，无法自动同步：', files: res.conflicting_dirty_files })
          } else {
            setError(res.reason || '主目录暂未满足快进同步条件。')
          }
        } else {
          setNotice(kodeT('主目录已同步至 {branch}', { branch: expectedBranch }))
        }
      } catch (err) {
        if (err?.conflicting_dirty_files?.length) {
          setConflict({ message: err.message || '主目录存在冲突脏文件，无法自动同步：', files: err.conflicting_dirty_files })
        } else {
          setError(err.message || '同步主目录失败。')
        }
      } finally {
        setBusyAction('')
      }
    }

    // Two steps: the safe pass, then the worktrees it held back for ignored
    // files, and only once the user confirms.
    const cleanupRepo = async (discardIgnored = false) => {
      const forceDiscard = discardIgnored === true
      setBusyAction('cleanup'); setError(''); setNotice(''); setConflict(null)
      try {
        const onlyPrunable = !forceDiscard && !((repo.counts?.cleanable ?? 0) > 0 || nonPrimary.some(wt => wt.cleanable && !wt.prunable))
        const res = await runWorktreeAction({ action: onlyPrunable ? 'prune' : 'cleanup', repo_path: repo.primary_path, ...(forceDiscard ? { discard_ignored: true } : {}) }, host)
        setNotice(describeCleanupResult(res, forceDiscard))
        setForcePrompt(forceDiscard ? 0 : countIgnoredSkips(res?.skipped))
      } catch (err) {
        setError(err.message || '清理 Worktree 失败。')
      } finally {
        setBusyAction('')
      }
    }

    const removeSingleWorktree = async (wt, force = false) => {
      const actionKey = `wt:${wt.path}`
      setBusyAction(actionKey); setError(''); setNotice(''); setConflict(null)
      try {
        const onlyPrunable = Boolean(wt.prunable && !wt.cleanable && !force)
        const res = await runWorktreeAction({
          action: onlyPrunable ? 'prune' : 'cleanup',
          worktree_path: wt.path,
          ...(force ? { confirm_discard: true } : {}),
        }, host)
        setConfirmDiscardPath(null)
        const skipped = Array.isArray(res?.skipped) ? res.skipped.find(row => normWorktreePath(worktreeSkipTarget(row)) === normWorktreePath(wt.path)) : null
        if (skipped) {
          const reasonCode = String(skipped.reason ?? '')
          const nonForceable = reasonCode === 'has_children' || reasonCode === 'session_online' || reasonCode === 'primary' || reasonCode.startsWith('removal_failed:') || isRepoLevelSkip(skipped)
          if (!force && !nonForceable) {
            setConfirmDiscardPath(wt.path)
            setError(kodeT('安全移除未通过：{reason}，确认无误可强制删除。', { reason: worktreeSkipLabel(skipped) }))
          } else {
            setError(kodeT('无法移除工作树：{reason}', { reason: worktreeSkipLabel(skipped) }))
          }
        } else {
          setNotice(kodeT('已移除分支工作树 {name}', { name: worktreeBranchLabel(wt) }))
        }
      } catch (err) {
        setError(err.message || '移除工作树失败。')
      } finally {
        setBusyAction('')
      }
    }

    // Zero-worktree primary-branch notice card (e.g. palm_link checked out on feature branch with 0 linked worktrees)
    if (nonPrimary.length === 0) {
      return h('section', {
        className: `kode-wt-repo-card is-primary-only${highlighted ? ' is-highlighted' : ''}`,
        'aria-label': kodeT('{name} 主目录分支状态', { name: title }),
      },
        h('div', { className: 'kode-wt-repo-head' },
          h('div', { className: 'kode-wt-repo-identity' },
            h(IconFolderCloseRegular, { size: 16, className: 'kode-wt-repo-icon', 'aria-hidden': true }),
            h('strong', { className: 'kode-wt-repo-title' }, title),
            h('span', { className: 'kode-wt-repo-path', title: repo.primary_path }, shortenWorktreePath(repo.primary_path)),
            drifted && h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning' }, kodeT('主目录偏离 {branch}', { branch: expectedBranch })),
            unsyncedCount > 0 && h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning' }, kodeT('待同步 {n}', { n: unsyncedCount }))),
          h('div', { className: 'kode-wt-repo-actions' },
            workspace && onCreateWorktree && h(Button, {
              size: 'sm',
              variant: 'ghost',
              disabled: Boolean(busyAction),
              onClick: () => onCreateWorktree(workspace),
            }, h(IconPlusOutlineRegular, { size: 14 }), '新建 Worktree'),
            canSyncPrimary && h(Button, {
              size: 'sm',
              variant: 'outline',
              disabled: Boolean(busyAction),
              onClick: syncPrimary,
            }, busyAction === 'sync' ? '同步中…' : '同步主目录'))),
        h('p', { className: 'kode-wt-primary-explain' },
          '该项目当前没有独立的分支 Worktree；主目录检出在 ',
          h('code', null, primaryBranch),
          kodeT('（默认分支为 {branch}）。如需切回默认分支并快进更新，可点击「同步主目录」。', { branch: expectedBranch })),
        notice && h('p', { role: 'status', className: 'kode-saved kode-wt-inline-notice' }, notice),
        h(WorktreeDirtyConflictNotice, { conflict }),
        error && h('p', { className: 'kode-error kode-worktree-error', role: 'alert' }, error))
    }

    return h('section', {
      className: `kode-wt-repo-card${highlighted ? ' is-highlighted' : ''}`,
      'aria-label': kodeT('{name} Worktree 状态', { name: title }),
    },
      h('div', { className: 'kode-wt-repo-head' },
        h('button', {
          type: 'button',
          className: 'kode-wt-repo-toggle',
          'aria-expanded': expanded,
          onClick: () => setExpanded(value => !value),
        },
          h(IconChevronDownOutlineRegular, { size: 14, className: 'kode-wt-repo-chevron', 'aria-hidden': true }),
          h(expanded && typeof IconFolderOpenRegular !== 'undefined' ? IconFolderOpenRegular : IconFolderCloseRegular, { size: 16, className: 'kode-wt-repo-icon', 'aria-hidden': true }),
          h('strong', { className: 'kode-wt-repo-title' }, title),
          h('span', { className: 'kode-wt-repo-path', title: repo.primary_path }, shortenWorktreePath(repo.primary_path)),
          h('span', { className: 'kode-wt-repo-count' }, kodeT('{n} 个分支', { n: rows.length === nonPrimary.length ? nonPrimary.length : `${rows.length}/${nonPrimary.length}` }))),
        h('div', { className: 'kode-wt-repo-meta' },
          isBareStore
            ? h('span', {
                className: 'kode-worktree-pill',
                'data-tone': 'neutral',
                title: '内部 Git 裸仓库（仅供查看与清理，不参与主目录同步）',
              }, '内部 Bare 仓库')
            : (drifted
              ? h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning', title: kodeT('主目录当前分支：{branch}', { branch: primaryBranch }) }, kodeT('主目录偏离 {branch}（当前 {current}）', { branch: expectedBranch, current: primaryBranch }))
              : h('span', { className: 'kode-wt-primary-tag', title: kodeT('主目录当前分支：{branch}', { branch: primaryBranch }) }, kodeT('主目录: {branch}', { branch: primaryBranch }))),
          !isBareStore && unsyncedCount > 0 && h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning' }, kodeT('待同步 {n}', { n: unsyncedCount }))),
        h('div', { className: 'kode-wt-repo-actions' },
          workspace && onCreateWorktree && h(Button, {
            size: 'sm',
            variant: 'ghost',
            disabled: Boolean(busyAction),
            onClick: () => onCreateWorktree(workspace),
          }, h(IconPlusOutlineRegular, { size: 14 }), '新建 Worktree'),
          canSyncPrimary && h(Button, {
            size: 'sm',
            variant: 'outline',
            disabled: Boolean(busyAction),
            onClick: syncPrimary,
          }, busyAction === 'sync' ? '同步中…' : '同步主目录'),
          canCleanup && h(Button, {
            size: 'sm',
            variant: 'outline',
            disabled: Boolean(busyAction),
            onClick: () => cleanupRepo(false),
          }, busyAction === 'cleanup' ? '清理中…' : '清理已同步/失效项'))),

      notice && h('p', { role: 'status', className: 'kode-saved kode-wt-inline-notice' }, notice),
      forcePrompt > 0 && h(ForceCleanupBar, {
        count: forcePrompt,
        busy: busyAction === 'cleanup',
        onCancel: () => setForcePrompt(0),
        onConfirm: () => void cleanupRepo(true),
      }),
      h(WorktreeDirtyConflictNotice, { conflict }),
      error && h('p', { className: 'kode-error kode-worktree-error', role: 'alert' }, error),

      expanded && rows.length > 0 && h('div', { className: 'kode-wt-table', role: 'list' },
        h('div', { className: 'kode-wt-table-head', 'aria-hidden': true },
          h('span', null, '分支与工作树目录'),
          h('span', null, '当前状态说明'),
          h('span', { className: 'is-right' }, '操作')),
        ...rows.map(wt => {
          const branchLabel = worktreeBranchLabel(wt)
          const baseBranch = wt.base_branch && wt.base_branch !== branchLabel ? wt.base_branch : null
          const overview = describeWorktreeOverview(wt)
          const targetSessionId = resolveWorktreeSessionTarget(wt.owner_session_id, host, sessionsById)
          const isOnline = Boolean(wt.session_online || wt.lifecycle === 'running')
          const isTmp = Boolean(wt.is_ephemeral_tmp || isEphemeralTmpPath(wt.path))
          const isRowBusy = busyAction === `wt:${wt.path}`
          const isConfirming = confirmDiscardPath === wt.path
          return h('div', { key: wt.path, className: 'kode-wt-row', role: 'listitem' },
            h('div', { className: 'kode-wt-col-main' },
              h('div', { className: 'kode-wt-branch-line' },
                h('span', { className: 'kode-wt-dot', 'data-tone': overview.dot, 'aria-hidden': true }),
                h('code', { className: 'kode-wt-branch-name', title: branchLabel }, branchLabel),
                baseBranch && h('span', { className: 'kode-wt-base' }, `→ ${baseBranch}`),
                wt.mr?.url && h('a', {
                  className: 'kode-wt-mr-link',
                  href: wt.mr.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  title: wt.mr.url,
                }, wt.mr.iid ? `#${wt.mr.iid}` : 'MR')),
              h('div', { className: 'kode-wt-path-line' },
                h('span', { className: 'kode-wt-path', title: wt.path }, shortenWorktreePath(wt.path)),
                isTmp && h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning' }, '/tmp 临时目录'))),

            h('div', { className: 'kode-wt-col-status' },
              h('div', { className: 'kode-wt-status-pills' },
                h('span', { className: 'kode-worktree-pill', 'data-tone': overview.tone }, overview.label),
                isOnline && overview.key !== 'running' && h('span', { className: 'kode-worktree-pill', 'data-tone': 'active' }, '运行中'),
                wt.merge_policy === 'mr_only' && h('span', { className: 'kode-worktree-pill', 'data-tone': 'neutral' }, '只提 MR')),
              overview.detail && h('span', { className: 'kode-wt-status-detail' }, overview.detail)),

            h('div', { className: 'kode-wt-col-actions' },
              targetSessionId && h(Button, {
                size: 'sm',
                variant: 'outline',
                'aria-label': kodeT('打开会话 {name}', { name: branchLabel }),
                onClick: () => void openSession?.(targetSessionId),
              }, '打开会话'),
              !isOnline && (wt.cleanable || wt.prunable) && h(Button, {
                size: 'sm',
                variant: 'ghost',
                disabled: Boolean(busyAction),
                'aria-label': kodeT('移除 {name}', { name: branchLabel }),
                onClick: () => void removeSingleWorktree(wt, false),
              }, isRowBusy ? '移除中…' : '移除'),
              !isOnline && !wt.cleanable && !wt.prunable && !isConfirming && h(Button, {
                size: 'sm',
                variant: 'ghost',
                className: 'kode-wt-discard-trigger',
                disabled: Boolean(busyAction),
                title: '强制删除该工作树',
                'aria-label': kodeT('删除 {name}', { name: branchLabel }),
                onClick: () => setConfirmDiscardPath(wt.path),
              }, typeof IconTrashOutlineRegular !== 'undefined' ? h(IconTrashOutlineRegular, { size: 14 }) : '删除')),

            isConfirming && h('div', { className: 'kode-wt-confirm-bar' },
              h('span', { className: 'kode-wt-confirm-text' },
                wt.dirty
                  ? kodeT('该工作树有未提交改动，强制删除后不可恢复，确认删除 {name}？', { name: branchLabel })
                  : wt.cleanable
                    ? kodeT('该工作树已合入并同步，但含有被忽略的文件，强制删除会连同这些文件一并删除，确认删除 {name}？', { name: branchLabel })
                    : kodeT('该分支尚未合入默认分支，确认强制移除工作树 {name}？', { name: branchLabel })),
              h('div', { className: 'kode-wt-confirm-actions' },
                h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(busyAction), onClick: () => setConfirmDiscardPath(null) }, '取消'),
                h(Button, { size: 'sm', variant: 'primary', className: 'kode-delete', disabled: Boolean(busyAction), onClick: () => void removeSingleWorktree(wt, true) }, isRowBusy ? '删除中…' : '确认强制删除'))))
        })))
  }
  function KodeWorktreesPage({ slots, workspaces: workspacesSvc, sessions, openSession }) {
    const { data: hostsData, loaded: hostsLoaded } = useProjectHosts()
    const [host, setHost] = useState(() => transport?.current ?? 'local')
    const [tab, setTab] = useState('all')
    const [query, setQuery] = useState('')
    const [focusedRepo, setFocusedRepo] = useState(() => {
      const initial = requestedWorktreeRepo
      requestedWorktreeRepo = null
      return initial ?? null
    })
    const [creatingWorkspace, setCreatingWorkspace] = useState(null)
    const [batchBusy, setBatchBusy] = useState(false)
    const [batchNotice, setBatchNotice] = useState('')
    const [batchError, setBatchError] = useState('')
    // Worktrees the last pass held back only for ignored files.
    const [forcePrompt, setForcePrompt] = useState(0)

    useEffect(() => {
      const onNavigate = () => {
        if (requestedWorktreeRepo) {
          setFocusedRepo(requestedWorktreeRepo)
          setTab('all')
          requestedWorktreeRepo = null
        }
      }
      window.addEventListener?.('kode-worktrees-navigate', onNavigate)
      return () => window.removeEventListener?.('kode-worktrees-navigate', onNavigate)
    }, [])
    useEffect(() => { setForcePrompt(0) }, [host])

    const { data: ledger, loaded, loading } = useWorktreeLedgerState(host, { immediate: true })
    const resolvedWorkspacesSvc = workspacesSvc ?? (typeof avatarContext !== 'undefined' ? avatarContext?.get?.('workspaces') : undefined)
    const catalogWorkspaces = useCatalogWorkspacesForHost(host, hostsData, resolvedWorkspacesSvc)
    const pageWatchedSessionIds = useMemo(() => collectWorktreeWatchedSessionIds(ledger, host), [ledger, host])
    const sessionsById = useSessionCatalogById(sessions, { watchedIds: pageWatchedSessionIds })
    const models = useMemo(() => resolveRepositoryModels(ledger, catalogWorkspaces), [ledger, catalogWorkspaces])
    const worktreeParents = (hostsData?.hosts ?? []).find(row => row.id === host)?.worktreeParents ?? {}
    const createCandidates = useMemo(() => resolveCreateWorktreeCandidates(models, catalogWorkspaces, worktreeParents), [models, catalogWorkspaces, worktreeParents])

    const totalWorktrees = models.reduce((sum, item) => sum + item.nonPrimary.length, 0)
    const activeTotal = models.reduce((sum, item) => sum + item.activeCount, 0)
    const cleanableTotal = models.reduce((sum, item) => sum + item.cleanableCount, 0)
    const primaryAttentionModels = models.filter(item => !isInternalBareStoreModel(item) && (item.drifted || item.unsyncedCount > 0))

    const normalizedQuery = query.trim().toLowerCase()
    const filterWorktreeRow = (model, wt) => {
      if (tab === 'active') {
        const key = describeWorktreeOverview(wt).key
        if (!(key === 'running' || key === 'ahead' || key === 'dirty' || key === 'unsynced' || wt.session_online)) return false
      } else if (tab === 'cleanable') {
        if (!(wt.cleanable || wt.prunable)) return false
      }
      if (!normalizedQuery) return true
      const hay = `${model.title} ${model.repo.primary_path} ${wt.branch ?? ''} ${wt.path ?? ''} ${wt.base_branch ?? ''}`.toLowerCase()
      return hay.includes(normalizedQuery)
    }

    const visibleGroups = useMemo(() => {
      if (tab === 'primary') {
        return primaryAttentionModels
          .filter(model => !normalizedQuery || `${model.title} ${model.repo.primary_path} ${model.repo.primary?.branch ?? ''}`.toLowerCase().includes(normalizedQuery))
          .map(model => ({ model, rows: model.nonPrimary }))
      }
      const out = []
      for (const model of models) {
        if (model.nonPrimary.length === 0) continue
        const rows = model.nonPrimary.filter(wt => filterWorktreeRow(model, wt))
        if (rows.length > 0) out.push({ model, rows })
      }
      return out
    }, [models, primaryAttentionModels, tab, normalizedQuery])

    const zeroWorktreeDrifted = useMemo(() => (
      tab === 'all'
        ? models.filter(model => !isInternalBareStoreModel(model) && model.nonPrimary.length === 0 && (model.drifted || model.unsyncedCount > 0) && (!normalizedQuery || `${model.title} ${model.repo.primary_path}`.toLowerCase().includes(normalizedQuery)))
        : []
    ), [models, tab, normalizedQuery])

    // Two steps: the safe pass, then the worktrees it held back for ignored
    // files, and only once the user confirms.
    const cleanupAllCleanable = async (discardIgnored = false) => {
      const forceDiscard = discardIgnored === true
      setBatchBusy(true); setBatchError(''); setBatchNotice('')
      try {
        const res = await runWorktreeAction({ action: 'cleanup', ...(forceDiscard ? { discard_ignored: true } : {}) }, host)
        setBatchNotice(describeCleanupResult(res, forceDiscard))
        setForcePrompt(forceDiscard ? 0 : countIgnoredSkips(res?.skipped))
      } catch (err) {
        setBatchError(err.message || '批量清理失败。')
      } finally {
        setBatchBusy(false)
      }
    }

    const hostOptions = (hostsData?.hosts ?? [{ id: 'local', name: '此计算机' }]).map(row => ({ value: row.id, label: row.name }))
    const showHostPicker = hostsLoaded && hostOptions.length > 1
    const canOpenCreateModal = host === (transport?.current ?? 'local') && Boolean(resolvedWorkspacesSvc)
    const handleOpenGlobalCreate = () => {
      if (!canOpenCreateModal || !createCandidates.length) return
      const focusedNorm = normWorktreePath(focusedRepo)
      const preferred = focusedNorm
        ? createCandidates.find(row => normWorktreePath(row.path) === focusedNorm)
        : null
      setCreatingWorkspace(preferred ?? createCandidates[0])
    }

    return h('div', { className: 'kode-settings-page kode-agent-settings kode-worktrees-page' },
      h('header', { className: 'kode-settings-brand' },
        h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, h(IconBranchOutlineRegular, { size: 20 })),
        h('div', { className: 'kode-settings-brand-meta' },
          h('h2', null, 'Worktree'),
          h('p', { className: 'kode-config-note' }, '按项目集中管理并行分支工作树、关联会话与主目录同步状态。'))),

      h('div', { className: 'kode-settings-layout' },
        h('div', { className: 'kode-memory-toolbar kode-wt-toolbar' },
          h('nav', { className: 'kode-settings-nav', 'aria-label': 'Worktree 视图切换' },
            h('button', { type: 'button', 'aria-current': tab === 'all' ? 'page' : undefined, onClick: () => setTab('all') },
              loaded ? kodeT('全部 ({n})', { n: totalWorktrees }) : '全部 (—)'),
            h('button', { type: 'button', 'aria-current': tab === 'active' ? 'page' : undefined, onClick: () => setTab('active') },
              loaded ? kodeT('进行中 ({n})', { n: activeTotal }) : '进行中 (—)'),
            h('button', { type: 'button', 'aria-current': tab === 'cleanable' ? 'page' : undefined, onClick: () => setTab('cleanable') },
              loaded ? kodeT('可清理 ({n})', { n: cleanableTotal }) : '可清理 (—)'),
            h('button', { type: 'button', 'aria-current': tab === 'primary' ? 'page' : undefined, onClick: () => setTab('primary') },
              loaded ? kodeT('主目录状态 ({n})', { n: primaryAttentionModels.length }) : '主目录状态 (—)'),
            h('button', { type: 'button', 'aria-current': tab === 'settings' ? 'page' : undefined, onClick: () => setTab('settings') }, '设置')),

          h('div', { className: 'kode-memory-header-actions kode-wt-header-actions' },
            tab !== 'settings' && h('div', { className: 'kode-wt-search' },
              h(IconSearchOutlineRegular, { size: 15, 'aria-hidden': true }),
              h('input', {
                type: 'search',
                value: query,
                placeholder: '搜索项目、分支或路径…',
                'aria-label': '搜索 Worktree',
                onChange: event => setQuery(event.target.value),
              })),
            showHostPicker && h('div', { className: 'kode-memory-host-picker' },
              h(SelectField, { label: '主机', showLabel: false, value: host, options: hostOptions, onChange: setHost })),
            tab !== 'settings' && h(Button, {
              type: 'button',
              variant: 'outline',
              className: 'kode-wt-toolbar-create-btn',
              disabled: batchBusy || !canOpenCreateModal || !createCandidates.length,
              title: !canOpenCreateModal
                ? kodeT('请先切换到目标执行主机后再新建 Worktree。')
                : (!createCandidates.length ? kodeT('当前暂无可创建 Worktree 的项目') : kodeT('新建 Worktree')),
              onClick: handleOpenGlobalCreate,
            }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '新建 Worktree'),
            tab !== 'settings' && cleanableTotal > 0 && h(Button, {
              type: 'button',
              variant: 'outline',
              disabled: batchBusy || loading,
              onClick: () => void cleanupAllCleanable(),
            }, batchBusy ? '正在清理…' : kodeT('一键清理 ({n})', { n: cleanableTotal })),
            h(Button, {
              type: 'button',
              variant: 'outline',
              disabled: batchBusy || loading,
              onClick: () => void refreshWorktreeLedger(host, { force: true }),
            }, loading ? '刷新中…' : '刷新'))),

        batchNotice && h('p', { role: 'status', className: 'kode-saved kode-memory-notice' }, batchNotice),
        forcePrompt > 0 && h(ForceCleanupBar, {
          count: forcePrompt,
          busy: batchBusy,
          onCancel: () => setForcePrompt(0),
          onConfirm: () => void cleanupAllCleanable(true),
        }),
        h(Failure, { text: batchError }),

        tab === 'settings'
          ? h('section', { className: 'kode-settings-section', 'aria-label': 'Worktree 自动清理设置' },
              h(WorktreeSettings, { host, slots }))
          : h('section', { className: 'kode-settings-section kode-wt-list-section', 'aria-label': 'Worktree 列表' },
              !loaded && !models.length && h('div', { className: 'kode-agent-row kode-memory-empty' },
                h(LoadingStatus, { label: '正在扫描 Git Worktree 状态…' }),
                h('strong', null, '正在读取各项目的 Git Worktree…')),

              loaded && visibleGroups.length === 0 && zeroWorktreeDrifted.length === 0 && h('div', { className: 'kode-agent-row kode-memory-empty' },
                h('strong', null,
                  normalizedQuery
                    ? '没有匹配的 Worktree 分支或项目'
                    : tab === 'cleanable'
                      ? '当前没有可清理的已同步或失效 Worktree'
                      : tab === 'active'
                        ? '当前没有进行中的未合入 Worktree'
                        : tab === 'primary'
                          ? '所有项目的主目录均与默认分支保持一致'
                          : '当前暂无独立的分支 Worktree'),
                tab === 'all' && !normalizedQuery && h('span', { className: 'kode-config-note' }, '在新建会话时点击项目选择器旁的「+ 新建 worktree」，即可创建隔离的并行开发分支目录。')),

              ...visibleGroups.map(({ model, rows }) => h(WorktreeRepositorySection, {
                key: model.repo.primary_path,
                model,
                rows,
                host,
                sessionsById,
                openSession,
                onCreateWorktree: canOpenCreateModal ? ws => setCreatingWorkspace(ws) : null,
                defaultExpanded: focusedRepo
                  ? normWorktreePath(model.repo.primary_path) === normWorktreePath(focusedRepo)
                  : (visibleGroups.length <= 3 || rows.length <= 8),
                highlighted: Boolean(focusedRepo && normWorktreePath(model.repo.primary_path) === normWorktreePath(focusedRepo)),
              })),

              zeroWorktreeDrifted.length > 0 && h('div', { className: 'kode-wt-drift-group' },
                h('h3', { className: 'kode-wt-subhead' }, '主目录分支提醒（无独立 Worktree）'),
                ...zeroWorktreeDrifted.map(model => h(WorktreeRepositorySection, {
                  key: model.repo.primary_path,
                  model,
                  rows: [],
                  host,
                  sessionsById,
                  openSession,
                  onCreateWorktree: canOpenCreateModal ? ws => setCreatingWorkspace(ws) : null,
                  highlighted: Boolean(focusedRepo && normWorktreePath(model.repo.primary_path) === normWorktreePath(focusedRepo)),
                }))))),

      canOpenCreateModal && h(WorktreeForm, {
        open: Boolean(creatingWorkspace),
        workspace: creatingWorkspace,
        workspaceOptions: createCandidates.some(row => row.workspaceId === creatingWorkspace?.workspaceId) ? createCandidates : undefined,
        onSelectWorkspace: setCreatingWorkspace,
        workspaces: resolvedWorkspacesSvc,
        onClose: () => setCreatingWorkspace(null),
        onCreated: async createdWorkspaceId => {
          setCreatingWorkspace(null)
          void refreshWorktreeLedger(host, { force: true })
          if (createdWorkspaceId) {
            closeKodePanel?.()
            await avatarContext?.get?.('uiWorkspace')?.openWorkspace?.(createdWorkspaceId)
          }
        },
      }))
  }
