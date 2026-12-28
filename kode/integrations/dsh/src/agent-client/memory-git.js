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

  function MemoryGit({ host, refresh, onSynced }) {
    const [status, setStatus] = useState(null)
    const [draft, setDraft] = useState(null)
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState('')
    const [readError, setReadError] = useState('')
    const [error, setError] = useState('')
    const [result, setResult] = useState('')
    const operation = useRef(false)
    const read = () => memoryCall('?view=git', null, host)
    const failure = error => error.code === 'KODE_SERVICE_UPDATE_REQUIRED'
      ? kodeT('更新所选主机的 Kode 服务后即可使用 Git 同步。')
      : error.message

    useEffect(() => {
      if (busy) return
      let active = true
      read().then(value => {
        if (active) { setStatus(value); setReadError('') }
      }, error => {
        if (active) setReadError(failure(error))
      })
      return () => { active = false }
    }, [refresh, busy])

    const update = (key, value) => setDraft(current => ({ ...current, [key]: value }))
    const toggle = () => {
      if (!open && status) {
        setDraft({
          remote: status.remote ?? '',
          branch: status.branch,
          auto_sync: status.auto_sync,
          auto_push: status.auto_push,
          sync_pending: status.sync_pending,
          backup_pa: status.backup_pa !== false,
        })
      }
      setOpen(!open)
    }
    const run = async (kind) => {
      if (operation.current || !status) return
      operation.current = true
      setBusy(kind)
      setError('')
      setResult('')
      try {
        if (kind === 'save') {
          setStatus(await memoryCall('', { action: 'git-configure', ...draft, remote: draft.remote.trim(), branch: draft.branch.trim(),
            backup_pa: draft.backup_pa !== false }, host))
          setOpen(false)
          setResult(kodeT('Git 设置已保存'))
        } else {
          // Preserve the host's automatic options during first-time initialization.
          if (!status.configured) {
            await memoryCall('', { action: 'git-configure', remote: status.remote ?? '',
              auto_sync: status.auto_sync, auto_push: status.auto_push, sync_pending: status.sync_pending,
              backup_pa: status.backup_pa !== false }, host)
          }
          const report = await memoryCall('', { action: 'git-sync', pull_only: kind === 'pull' }, host)
          if (report.skipped_reason) {
            setResult(kodeT('Git 同步已跳过：{reason}', { reason: report.skipped_reason }))
          } else {
            setResult(memoryGitSummary(report))
            await onSynced()
          }
        }
      } catch (error) {
        setError(failure(error))
      } finally {
        operation.current = false
        setBusy('')
      }
    }

    const binding = status?.remote
      ? `${status.branch} · ${status.remote}`
      : status?.initialized
        ? [status.branch, kodeT('仅本地 Git')].join(' · ')
        : status ? kodeT('Git 尚未配置') : readError ? kodeT('Git 状态不可用') : kodeT('正在读取 Git 状态…')
    return h('div', { className: 'kode-memory-git', 'aria-busy': Boolean(busy) },
      h('div', { className: 'kode-memory-git-row' },
        h('span', { className: 'kode-memory-git-binding', title: binding }, binding),
        h(Button, { type: 'button', variant: 'outline', disabled: !status || !!busy, 'aria-expanded': open,
          'aria-controls': 'kode-memory-git-options', onClick: toggle }, kodeT('Git 设置')),
        h(Button, { type: 'button', variant: 'outline', disabled: !status || !!busy || open, onClick: () => run('sync') },
          busy === 'sync' ? kodeT('正在同步…') : kodeT('同步 Git'))),
      open && draft && h('form', { id: 'kode-memory-git-options', className: 'kode-memory-git-options',
        onSubmit: event => { event.preventDefault(); void run('save') } },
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
            ['sync_pending', kodeT('将待审批记忆纳入 Git 历史')],
            ['backup_pa', kodeT('同时备份 PA 替身配置与复盘（kode-pa 分支）')],
          ].map(([key, label]) => h('label', { key, className: 'kode-memory-git-check' },
            h('input', { type: 'checkbox', role: 'switch', checked: key === 'backup_pa' ? draft[key] !== false : draft[key],
              onChange: event => update(key, event.target.checked) }), label)),
          h('div', { className: 'kode-memory-git-actions' },
            h(Button, { type: 'button', variant: 'outline', disabled: !!busy || !status.remote, onClick: () => run('pull') },
              busy === 'pull' ? kodeT('正在同步…') : kodeT('仅拉取已保存的远端')),
            h(Button, { type: 'submit', variant: 'primary', disabled: !!busy }, busy === 'save' ? kodeT('正在保存…') : kodeT('保存'))))),
      (error || readError || status?.last_error) && h('p', { role: 'alert', className: 'kode-error' }, error || readError || (
        status.last_error === 'pending_history'
          ? kodeT('未推送的 Git 历史包含待审批记忆，推送已暂停。')
          : kodeT('上次 Git 操作失败：{operation}', { operation: status.last_error }))),
      result && h('p', { role: 'status', className: 'kode-config-note' }, result),
      !result && status?.last_success && h('p', { className: 'kode-config-note' },
        formatMemoryTime(status.last_success.at), ' · ', memoryGitSummary(status.last_success.report)))
  }
