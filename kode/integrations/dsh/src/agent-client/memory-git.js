  function memoryGitSummary(report) {
    const changes = [
      report.initialized && kodeT('已初始化'),
      report.committed && kodeT('已提交'),
      report.pulled && kodeT('已拉取'),
      report.pushed && kodeT('已推送'),
      report.reconciled > 0 && kodeT('已更新 {n} 条索引', { n: report.reconciled }),
    ].filter(Boolean)
    return changes.join(' · ') || kodeT('Git 同步完成，无变更')
  }

  function formatMemoryShortTime(iso) {
    if (!iso) return ''
    try {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const locale = typeof kodeLocaleRuntime === 'undefined' ? undefined : kodeLocaleRuntime?.getSnapshot?.().active || undefined
      return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
    } catch { return '' }
  }

  function useMemoryGit({ host, refresh, onSynced }) {
    const [status, setStatus] = useState(null)
    const [draft, setDraft] = useState(null)
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState('')
    const [readError, setReadError] = useState('')
    const [error, setError] = useState('')
    const [result, setResult] = useState('')
    const operation = useRef(false)
    const anchor = useRef(null)
    const trigger = useRef(null)
    const hostRef = useRef(host)
    if (hostRef.current !== host) hostRef.current = host
    const onSyncedRef = useRef(onSynced)
    onSyncedRef.current = onSynced

    const read = targetHost => memoryCall('?view=git', null, targetHost)
    const failure = err => err?.code === 'KODE_SERVICE_UPDATE_REQUIRED'
      ? kodeT('更新所选主机的 Kode 服务后即可使用 Git 同步。')
      : (err?.message || kodeT('同步失败'))

    useEffect(() => {
      setStatus(null)
      setDraft(null)
      setOpen(false)
      setBusy('')
      setReadError('')
      setError('')
      setResult('')
      operation.current = false
    }, [host])

    useEffect(() => {
      if (busy) return
      let active = true
      const targetHost = host
      read(targetHost).then(value => {
        if (active && hostRef.current === targetHost) { setStatus(value); setReadError('') }
      }, err => {
        if (active && hostRef.current === targetHost) setReadError(failure(err))
      })
      return () => { active = false }
    }, [host, refresh, busy])

    useEffect(() => {
      if (!open) return
      const onPointerDown = event => {
        if (!anchor.current?.contains?.(event.target)) setOpen(false)
      }
      const onKeyDown = event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus?.()
      }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown, true)
      }
    }, [open])

    const seedDraft = () => {
      if (!status) return
      setDraft({
        remote: status.remote ?? '',
        branch: status.branch,
        auto_sync: status.auto_sync,
        auto_push: status.auto_push,
        sync_pending: status.sync_pending,
        backup_pa: status.backup_pa !== false,
      })
    }
    const update = (key, value) => setDraft(current => ({ ...current, [key]: value }))
    const openSettings = () => {
      if (!status) return
      seedDraft()
      setOpen(true)
    }
    const closeSettings = () => setOpen(false)
    const toggle = () => {
      if (!open) {
        if (!status) return
        seedDraft()
      }
      setOpen(!open)
    }
    const run = async kind => {
      if (operation.current || !status) return
      const targetHost = host
      operation.current = true
      setBusy(kind)
      setError('')
      setResult('')
      try {
        if (kind === 'save') {
          const next = await memoryCall('', { action: 'git-configure', ...draft, remote: draft.remote.trim(), branch: draft.branch.trim(),
            backup_pa: draft.backup_pa !== false }, targetHost)
          if (hostRef.current === targetHost) {
            setStatus(next)
            setOpen(false)
            setResult(kodeT('Git 设置已保存'))
          }
        } else {
          // Preserve the host's automatic options during first-time initialization.
          if (!status.configured) {
            await memoryCall('', { action: 'git-configure', remote: status.remote ?? '',
              auto_sync: status.auto_sync, auto_push: status.auto_push, sync_pending: status.sync_pending,
              backup_pa: status.backup_pa !== false }, targetHost)
          }
          const report = await memoryCall('', { action: 'git-sync', pull_only: kind === 'pull' }, targetHost)
          if (hostRef.current === targetHost) {
            if (report.skipped_reason) {
              setResult(kodeT('Git 同步已跳过：{reason}', { reason: report.skipped_reason }))
            } else {
              setResult(memoryGitSummary(report))
              await onSyncedRef.current?.()
            }
          }
        }
      } catch (err) {
        if (hostRef.current === targetHost) setError(failure(err))
      } finally {
        operation.current = false
        if (hostRef.current === targetHost) setBusy('')
      }
    }

    const alertText = error || readError || (
      status?.last_error
        ? (status.last_error === 'pending_history'
            ? kodeT('未推送的 Git 历史包含待审批记忆，推送已暂停。')
            : kodeT('上次 Git 操作失败：{operation}', { operation: status.last_error }))
        : ''
    )
    const state = (busy === 'sync' || busy === 'pull') ? 'syncing'
      : alertText ? 'error'
      : !status ? 'loading'
      : (!status.configured && !status.initialized) ? 'unconfigured'
      : 'synced'
    const binding = status?.remote
      ? `${status.branch} · ${status.remote}`
      : status?.initialized
        ? [status.branch, kodeT('仅本地 Git')].join(' · ')
        : status ? kodeT('Git 尚未配置') : readError ? kodeT('Git 状态不可用') : kodeT('正在读取 Git 状态…')
    const shortTime = status?.last_success?.at ? formatMemoryShortTime(status.last_success.at) : ''
    const branchLabel = status?.branch || 'Git'
    const metaText = state === 'syncing' ? kodeT('同步中…')
      : state === 'error' ? kodeT('同步失败')
      : state === 'loading' ? '…'
      : state === 'unconfigured' ? kodeT('未配置')
      : (!status?.remote && status?.initialized) ? kodeT('仅本地')
      : shortTime ? kodeT('已同步 {time}', { time: shortTime })
      : kodeT('已同步')

    return {
      status, draft, open, busy, readError, error, result,
      alertText, state, binding, branchLabel, metaText,
      anchor, trigger, update, toggle, openSettings, closeSettings, run,
    }
  }

  function MemoryGitCapsule({ git }) {
    const { status, draft, open, busy, result, alertText, state, binding, branchLabel, metaText, anchor, trigger, update, toggle, closeSettings, run } = git
    const dotTone = state === 'error' ? 'error' : state === 'syncing' ? 'syncing' : state === 'synced' ? 'ok' : 'idle'
    const syncLabel = busy === 'sync' ? kodeT('正在同步…') : kodeT('同步 Git')
    const badgeLabel = state === 'error' ? kodeT('同步失败')
      : state === 'syncing' ? kodeT('同步中…')
      : state === 'unconfigured' ? kodeT('未配置')
      : kodeT('已同步')
    const statusLine = result || (status?.last_success
      ? `${formatMemoryTime(status.last_success.at)} · ${memoryGitSummary(status.last_success.report)}`
      : '')

    return h('div', { className: 'kode-memory-git-anchor', ref: anchor, 'aria-busy': Boolean(busy) },
      h('div', { className: 'kode-memory-git-capsule', 'data-state': state },
        h('button', {
          type: 'button',
          ref: trigger,
          className: 'kode-memory-git-main',
          disabled: !status && !alertText,
          'aria-expanded': open,
          'aria-controls': 'kode-memory-git-popover',
          title: binding,
          onClick: toggle,
        },
          h('span', { className: 'kode-memory-status-dot', 'data-tone': dotTone, 'aria-hidden': true }),
          h('span', { className: 'kode-memory-git-branch' }, h(MemoryText, { value: branchLabel })),
          h('span', { className: 'kode-memory-git-meta' }, '· ', metaText)),
        h('button', {
          type: 'button',
          className: 'kode-memory-git-sync',
          disabled: !status || !!busy,
          'aria-label': syncLabel,
          title: syncLabel,
          onClick: () => run('sync'),
        }, h(IconRefreshOutlineRegular, { size: 12, className: busy === 'sync' || busy === 'pull' ? 'kode-memory-spin' : undefined, 'aria-hidden': true }))),
      result && !open && h('span', { role: 'status', className: 'kode-sr-only' }, result),
      open && draft && status && h('div', {
        id: 'kode-memory-git-popover',
        className: 'kode-scope-popover kode-memory-git-popover',
        role: 'region',
        'aria-label': kodeT('Git 同步设置'),
      },
        h('div', { className: 'kode-memory-git-pop-head' },
          h('strong', null, kodeT('Git 同步设置')),
          h('span', { className: 'kode-memory-git-badge', 'data-state': state }, badgeLabel)),
        h('div', { className: 'kode-memory-git-binding', title: binding },
          h(MemoryText, { value: binding }),
          statusLine && h('span', { role: result ? 'status' : undefined, className: 'kode-config-note' }, statusLine)),
        alertText && h('p', { role: 'alert', className: 'kode-error kode-memory-git-pop-error' }, alertText),
        h('form', {
          id: 'kode-memory-git-options',
          className: 'kode-memory-git-options',
          onSubmit: event => { event.preventDefault(); void run('save') },
        },
          h('fieldset', { disabled: !!busy },
            h('label', null, kodeT('Git 远端地址'),
              h('input', { type: 'text', value: draft.remote, autoComplete: 'off', spellCheck: false,
                title: draft.remote, placeholder: 'git@example.com:team/memory.git',
                onChange: event => update('remote', event.target.value) })),
            h('label', null, kodeT('Git 分支'),
              h('input', { type: 'text', value: draft.branch, required: true, readOnly: status.initialized,
                autoComplete: 'off', spellCheck: false, title: draft.branch,
                onChange: event => update('branch', event.target.value) })),
            h('p', { className: 'kode-config-note' }, kodeT('留空并保存会移除 origin。')),
            ...[
              ['auto_sync', kodeT('自动同步')],
              ['auto_push', kodeT('自动推送')],
              ['backup_pa', kodeT('同时备份 PA 替身配置与复盘（kode-pa 分支）')],
              ['sync_pending', kodeT('将待审批记忆纳入 Git 历史')],
            ].map(([key, label]) => h('label', { key, className: 'kode-memory-git-check' },
              h('input', { type: 'checkbox', checked: draft[key], onChange: event => update(key, event.target.checked) }), label)),
            h('div', { className: 'kode-memory-git-actions' },
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy || !status.remote, onClick: () => run('pull') },
                busy === 'pull' ? kodeT('正在同步…') : kodeT('仅拉取已保存的远端')),
              h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: !!busy, onClick: closeSettings }, kodeT('取消')),
              h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: !!busy }, busy === 'save' ? kodeT('正在保存…') : kodeT('保存')))))))
  }

  function MemoryGitAlertBanner({ git }) {
    if (!git?.alertText) return null
    const title = git.status?.last_error === 'pending_history' ? kodeT('Git 推送已暂停') : kodeT('Git 同步异常')
    return h('div', { className: 'kode-memory-git-alert', role: 'alert' },
      h('div', { className: 'kode-memory-git-alert-copy' },
        h('span', { className: 'kode-memory-status-dot', 'data-tone': 'error', 'aria-hidden': true }),
        h('strong', null, title),
        h('span', { className: 'kode-memory-git-alert-text' }, git.alertText)),
      h('div', { className: 'kode-memory-git-alert-actions' },
        git.status && h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!git.busy, onClick: git.openSettings }, kodeT('Git 设置')),
        git.status && h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-memory-git-retry', disabled: !!git.busy, onClick: () => git.run('sync') },
          git.busy === 'sync' ? kodeT('正在同步…') : kodeT('重试同步'))))
  }

  function MemoryGit({ host, refresh, onSynced }) {
    const git = useMemoryGit({ host, refresh, onSynced })
    return h(React.Fragment, null,
      h(MemoryGitCapsule, { git }),
      h(MemoryGitAlertBanner, { git }))
  }
