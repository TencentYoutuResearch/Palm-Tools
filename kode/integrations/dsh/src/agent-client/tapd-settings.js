  async function tapdCall(body = null) {
    const response = await fetchHost(
      '/api/kode/tapd',
      body ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin', cache: 'no-store' },
      'local',
    )
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? 'TAPD 服务暂不可用')
    return value
  }

  function tapdSourceSummary(status) {
    if (!status?.configured) return '尚未配置，填入 Token 保存后所有 Agent 会话即可直接使用 TAPD 工具'
    if (status.source === 'local_mcp') return kodeT('已自动复用本机全局配置（{source}），无需额外填写', { source: status.source_label || kodeT('本地 MCP') })
    if (status.source === 'env') return kodeT('已自动识别本机环境变量（{source}），无需额外填写', { source: status.source_label || kodeT('TAPD 环境变量') })
    return '使用 Kode 本机私有配置（仅保存在本机 0600 凭证文件中，不会同步外发）'
  }

  function TapdBridgeCard() {
    const [state, setState] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [token, setToken] = useState('')
    const [workspaceId, setWorkspaceId] = useState(null)
    const [workspaceName, setWorkspaceName] = useState(null)
    const [site, setSite] = useState(null)
    const [mcpUrl, setMcpUrl] = useState(null)
    const [apiBase, setApiBase] = useState(null)
    const [apiUser, setApiUser] = useState(null)
    const [apiPassword, setApiPassword] = useState('')
    const [workspaces, setWorkspaces] = useState([])

    const load = async () => {
      setError('')
      try { setState(await tapdCall()) } catch (err) { setError(err.message) }
    }
    useEffect(() => { void load() }, [])

    const status = state?.status
    const config = state?.config ?? { enabled: true, site: 'auto', default_workspace_id: '', default_workspace_name: '', mcp_url: '', api_base: '' }
    const currentSite = site ?? config.site ?? 'auto'
    const currentWsId = workspaceId ?? status?.default_workspace_id ?? config.default_workspace_id ?? ''
    const currentWsName = workspaceName ?? status?.default_workspace_name ?? config.default_workspace_name ?? ''
    const currentUser = apiUser ?? status?.api_user ?? ''

    const save = async ({ verify = false, clear = false } = {}) => {
      setBusy(true); setError(''); setNotice('')
      try {
        const patch = {
          enabled: config.enabled !== false,
          site: currentSite,
          default_workspace_id: currentWsId.trim(),
          default_workspace_name: currentWsName.trim(),
          ...(currentSite === 'custom' ? {
            mcp_url: (mcpUrl ?? config.mcp_url ?? '').trim(),
            api_base: (apiBase ?? config.api_base ?? '').trim(),
          } : {}),
        }
        const credentials = clear
          ? { clear: true }
          : (token.trim() || apiUser !== null || apiPassword.trim())
            ? {
              ...(token.trim() ? { token: token.trim() } : {}),
              ...(apiUser !== null ? { api_user: currentUser.trim() } : {}),
              ...(apiPassword.trim() ? { api_password: apiPassword.trim() } : {}),
            }
            : null
        const res = await tapdCall({ action: 'configure', config: patch, credentials, verify })
        setState(prev => ({ ...prev, status: res.status, config: res.config }))
        setToken(''); setApiPassword('')
        if (Array.isArray(res.verified?.workspaces)) setWorkspaces(res.verified.workspaces)
        setNotice(clear
          ? '已清除 Kode 自存凭证'
          : res.verified
            ? kodeT('已保存并通过 {channel} 验证（可访问 {n} 个项目）', { channel: res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD OpenAPI', n: res.verified.workspace_count ?? 0 })
            : '已保存 TAPD 配置')
      } catch (err) {
        setError(err.message)
      } finally {
        setBusy(false)
      }
    }

    const probeWorkspaces = async () => {
      setBusy(true); setError(''); setNotice('')
      try {
        const res = await tapdCall({ action: 'workspaces' })
        const list = Array.isArray(res.workspaces) ? res.workspaces : []
        setWorkspaces(list)
        setNotice(kodeT('连接正常（{channel}），共读取到 {n} 个参与项目', { channel: res.channel === 'mcp' ? 'MCP' : 'OpenAPI', n: list.length }))
      } catch (err) {
        setError(err.message)
      } finally {
        setBusy(false)
      }
    }

    const badgeText = !status
      ? '读取中…'
      : !status.enabled
        ? '已停用'
        : !status.configured
          ? '待配置'
          : status.source === 'kode'
            ? '已就绪 · 本机配置'
            : '已就绪 · 自动识别'

    return h('div', { className: 'kode-agent-row kode-wecom-card kode-tapd-card' },
      h('div', { className: 'kode-agent-row-head' },
        h('span', { className: 'kode-agent-name' }, 'TAPD 需求与缺陷'),
        h('span', { role: 'status', className: 'kode-agent-tag' }, badgeText),
        h('div', { className: 'kode-agent-row-actions' },
          status?.configured && h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void probeWorkspaces() }, '拉取项目 / 测试'),
          h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void load() }, '刷新状态'))),
      h('p', { className: 'kode-config-note' }, tapdSourceSummary(status)),
      h('form', {
        className: 'kode-agent-editor',
        onSubmit: event => { event.preventDefault(); void save({ verify: Boolean(token.trim() || apiPassword.trim() || status?.configured) }) },
      },
        h('label', { className: 'kode-field' },
          h('span', null, '个人访问令牌 Token（仅保存在本机）'),
          h('input', {
            type: 'password',
            value: token,
            disabled: busy,
            autoComplete: 'new-password',
            placeholder: status?.configured
              ? (status.has_saved_credentials ? '已保存在本机，留空则不修改' : '已自动识别本机凭证，留空直接复用；填写可覆盖')
              : '粘贴 TAPD 个人访问令牌（Personal Access Token）',
            onChange: event => setToken(event.target.value),
          })),
        workspaces.length > 0 && h(SelectField, {
          label: '从参与的 TAPD 项目选择默认项目',
          value: currentWsId,
          disabled: busy,
          options: [
            { value: '', label: '不指定默认项目（按会话自动识别）' },
            ...workspaces.map(row => ({ value: row.id, label: `${row.name} (${row.id})` })),
          ],
          onChange: value => {
            const picked = workspaces.find(row => row.id === value)
            setWorkspaceId(value)
            setWorkspaceName(picked?.name ?? '')
          },
        }),
        h('label', { className: 'kode-field' },
          h('span', null, '默认项目 ID（workspace_id，可选）'),
          h('input', {
            value: currentWsId,
            disabled: busy,
            placeholder: '例如：70139249（设置后查需求/Bug 无需每次输入项目 ID）',
            onChange: event => setWorkspaceId(event.target.value),
          })),
        h('details', null,
          h('summary', null, '高级选项（内外网切换 / OpenAPI 应用密钥）'),
          h(SelectField, {
            label: 'TAPD 服务网络',
            value: currentSite,
            disabled: busy,
            options: [
              { value: 'auto', label: '自动识别（优先内网 woa，自动回退公网 tapd.cn）' },
              { value: 'woa', label: '腾讯内网（mcp-oa.tapd.woa.com / apiv2.tapd.woa.com）' },
              { value: 'cn', label: '公网 SaaS（mcp.tapd.cn / api.tapd.cn）' },
              { value: 'custom', label: '自定义服务器地址' },
            ],
            onChange: value => setSite(value),
          }),
          currentSite === 'custom' && h('div', { className: 'kode-watch-grid' },
            h('label', { className: 'kode-field' },
              h('span', null, '自定义 MCP 地址（可选）'),
              h('input', { value: mcpUrl ?? config.mcp_url ?? '', disabled: busy, placeholder: 'https://mcp.example.com/mcp/', onChange: event => setMcpUrl(event.target.value) })),
            h('label', { className: 'kode-field' },
              h('span', null, '自定义 OpenAPI 地址（可选）'),
              h('input', { value: apiBase ?? config.api_base ?? '', disabled: busy, placeholder: 'https://api.tapd.cn', onChange: event => setApiBase(event.target.value) }))),
          h('div', { className: 'kode-watch-grid' },
            h('label', { className: 'kode-field' },
              h('span', null, 'OpenAPI 应用账号（api_user，可选）'),
              h('input', { value: currentUser, disabled: busy, autoComplete: 'off', placeholder: '用于项目发版建版本或无 MCP 环境', onChange: event => setApiUser(event.target.value) })),
            h('label', { className: 'kode-field' },
              h('span', null, 'OpenAPI 应用密钥（api_password，可选）'),
              h('input', { type: 'password', value: apiPassword, disabled: busy, autoComplete: 'new-password', placeholder: status?.has_openapi ? '已配置，留空则不修改' : '', onChange: event => setApiPassword(event.target.value) })))),
        h('div', { className: 'kode-agent-row-actions' },
          h(Button, { type: 'submit', variant: 'primary', disabled: busy }, busy ? '正在保存…' : '保存并验证'),
          status?.has_saved_credentials && h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void save({ clear: true }) }, '清除本机自存凭证'))),
      notice && h('p', { role: 'status', className: 'kode-saved kode-memory-notice' }, notice),
      h(Failure, { text: error }))
  }
