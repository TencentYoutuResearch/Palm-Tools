  /** Match src/model-alias.js: decompose legacy Cursor bracketed IDs (e.g. grok-4.7[context=256k,reasoning_effort=high,fast=true]). */
  function parseCursorModelVariant(id) {
    const match = typeof id === 'string' && /^([^\[\]]+)\[([^\[\]]+)\]$/.exec(id)
    if (!match) return undefined
    const pairs = match[2].split(',').map(part => /^([A-Za-z0-9_.-]+)=([^=,]+)$/.exec(part.trim()))
    if (pairs.some(pair => !pair)) return undefined
    const parameters = Object.fromEntries(pairs.map(([, key, value]) => [key, value.trim()]))
    if (Object.keys(parameters).length !== pairs.length) return undefined
    const { reasoning_effort, reasoning, effort, thinking, thought_level, fast, ...modelConfig } = parameters
    return {
      model: match[1],
      parameters,
      reasoningEffort: reasoning_effort ?? reasoning ?? effort ?? thinking ?? thought_level,
      fast: fast === 'true' ? true : fast === 'false' ? false : undefined,
      modelConfig: Object.keys(modelConfig).length ? modelConfig : undefined,
    }
  }
  function normalizeDelegationSelection(role, models = []) {
    const rawModel = role?.model || ''
    const exact = rawModel && models.find(m => m.id === rawModel)
    const variant = !exact && rawModel ? parseCursorModelVariant(rawModel) : undefined
    const model = variant && (!models.length || models.some(m => m.id === variant.model)) ? variant.model : rawModel
    const reasoningEffort = role?.reasoningEffort || variant?.reasoningEffort || ''
    const fast = typeof role?.fast === 'boolean' ? role.fast : variant?.fast
    const modelConfig = {
      ...(variant?.modelConfig ?? {}),
      ...(role?.modelConfig && typeof role.modelConfig === 'object' && !Array.isArray(role.modelConfig) ? role.modelConfig : {}),
    }
    return { model, reasoningEffort, fast, modelConfig }
  }
  function delegationRoleAvatarProfile(profileId, modelId, profiles, avatarRules, avatars) {
    const matched = (profiles || []).find(item => item.id === profileId)
    const effectiveModel = modelId || matched?.defaultModel || ''
    const inferredType = matched?.type || (typeof panelAgentTypeFromName === 'function' ? panelAgentTypeFromName(profileId) : null) || 'custom'
    const base = matched
      ? { ...matched }
      : { id: profileId || undefined, name: profileId || 'Agent', type: inferredType, ...(inferredType === 'custom' && profileId ? { monogram: String(profileId).replace(/[\s._\-/]+/g, '').slice(0, 2).toUpperCase() } : {}) }
    if (typeof resolveProfileWithAvatarRules === 'function') {
      return resolveProfileWithAvatarRules({
        profile: base,
        agentId: profileId || base.id || inferredType,
        agentType: inferredType,
        model: effectiveModel,
        rules: avatarRules,
        avatars,
      })
    }
    return { ...base, avatar: null }
  }
  function DelegationRoleEditor({ role, profiles, busy, isNew, onSave, onRemove, onCancel }) {
    const [draft, setDraft] = useState(() => {
      const normalized = normalizeDelegationSelection(role)
      return {
        profileId: role.profileId || '',
        name: role.name || '',
        description: role.description || '',
        model: normalized.model,
        reasoningEffort: normalized.reasoningEffort,
        fast: normalized.fast,
        modelConfig: normalized.modelConfig,
        permissionCeiling: role.permissionCeiling ?? '',
        readOnly: role.readOnly === undefined ? '' : String(role.readOnly),
        maxDepth: role.maxDepth ?? '',
        maxChildren: role.maxChildren ?? '',
      }
    })
    const store = directory(undefined, 'local', true, draft.profileId, draft.model || undefined)
    const [confirm, setConfirm] = useState(false)
    useEffect(() => { if (draft.profileId) void store.load() }, [store, draft.profileId])
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    const data = snap.data || {}
    const list = profiles || []
    const models = (data.models || []).filter((m) => m && m.id !== 'default')
    const current = models.find((m) => m.id === draft.model)
    const efforts = (current && current.reasoningEfforts) || []
    const configOptions = (current && current.modelConfigOptions) || []
    const fastCap = current && current.fastCapability
    const draftConfig = draft.modelConfig || {}
    const loading = Boolean(draft.profileId && !snap.data && !snap.error)
    const modelError = data.modelError || snap.error || null
    const missingProfile = !!draft.profileId && !list.some((p) => p.id === draft.profileId)
    const missingModel = !!draft.model && !current && !loading && !modelError
    const missingEffort = !!draft.reasoningEffort && !efforts.some((e) => e.id === draft.reasoningEffort) && !loading && !modelError
    const missingConfig = !!current && !loading && !modelError && Object.entries(draftConfig).some(([key, value]) => {
      if (value == null || value === '') return false
      const param = configOptions.find((p) => p.id === key)
      return !param || !(param.options || []).some((o) => o.value === value)
    })
    const showEffort = !!draft.model && (efforts.length > 0 || !!draft.reasoningEffort)
    const set = (patch) => setDraft((d) => Object.assign({}, d, patch))
    const keep = (opts, value, text) => (value && !opts.some((o) => o.value === value) ? opts.concat([{ value, label: text }]) : opts)
    const profileOptions = keep(list.map((p) => ({ value: p.id, label: p.name || p.id })), draft.profileId, kodeT('{value}（不可用）', { value: draft.profileId }))
    const modelOptions = keep([{ value: '', label: '跟随 Agent 默认' }].concat(models.map((m) => ({ value: m.id, label: m.displayName || m.name || m.id }))), draft.model, kodeT('{value}（不可用）', { value: draft.model }))
    const effortOptions = keep([{ value: '', label: '默认' }].concat(efforts.map((e) => ({ value: e.id, label: e.name || e.label || e.id }))), draft.reasoningEffort, kodeT('{value}（不可用）', { value: draft.reasoningEffort }))
    const canSave = !busy && !!draft.name.trim() && !!draft.description.trim() && !!draft.profileId && !missingProfile && (!draft.model || (!loading && !modelError && !missingModel && !missingEffort && !missingConfig))
    const submit = (e) => {
      e.preventDefault()
      const out = { id: role.id, enabled: role.enabled, profileId: draft.profileId, name: draft.name.trim(), description: draft.description.trim() }
      if (draft.permissionCeiling) out.permissionCeiling = draft.permissionCeiling
      if (draft.readOnly !== '') out.readOnly = draft.readOnly === 'true'
      for (const key of ['maxDepth', 'maxChildren']) {
        if (draft[key] !== '') out[key] = Number(draft[key])
      }
      if (draft.model) {
        out.model = draft.model
        if (draft.reasoningEffort) out.reasoningEffort = draft.reasoningEffort
        if (fastCap && typeof draft.fast === 'boolean') out.fast = draft.fast
        if (configOptions.length > 0) {
          const cleanConfig = {}
          for (const parameter of configOptions) {
            const val = draftConfig[parameter.id]
            if (val != null && val !== '') cleanConfig[parameter.id] = val
          }
          if (Object.keys(cleanConfig).length > 0) out.modelConfig = cleanConfig
        }
      }
      if (canSave) void onSave(out)
    }
    const warn = []
    if (modelError) warn.push(String(modelError))
    if (missingProfile) warn.push(kodeT('绑定的 Agent 已移除，请重新选择。'))
    if (missingModel) warn.push(kodeT('此 Agent 已不提供所选模型。'))
    if (missingEffort) warn.push(kodeT('当前推理强度不可用。'))
    if (missingConfig) warn.push(kodeT('当前模型参数不可用。'))
    const previewProfile = delegationRoleAvatarProfile(draft.profileId, draft.model, list, avatarRules?.rules, avatarLibrary?.avatars)
    const selectedProfileName = list.find(p => p.id === draft.profileId)?.name || draft.profileId || '未指定 CLI'
    return h('div', { className: 'kode-agent-editor' },
      h('form', { className: 'kode-config-form', onSubmit: submit },
        typeof AgentAvatar !== 'undefined' && AgentAvatar && h('div', { className: 'kode-delegation-editor-preview' },
          h('span', { className: 'kode-delegation-avatar', 'aria-hidden': true },
            h(AgentAvatar, { profile: previewProfile, host: 'local', size: 32 })),
          h('div', { className: 'kode-delegation-editor-preview-copy' },
            h('strong', null, draft.name.trim() || '职责头像预览'),
            h('span', { className: 'kode-config-note' }, [selectedProfileName, draft.model || kodeT('跟随 Agent 默认')].filter(Boolean).join(' · ')))),
        h('label', { className: 'kode-field' },
          h('span', null, '职责名称'),
          h('input', { type: 'text', autoFocus: true, value: draft.name, maxLength: 80, required: true, disabled: busy, 'aria-label': '职责名称', onChange: (e) => set({ name: e.target.value }) })),
        h('label', { className: 'kode-field' },
          h('span', null, '职责描述'),
          h('textarea', { value: draft.description, maxLength: 1000, rows: 3, required: true, disabled: busy, 'aria-label': '职责描述', onChange: (e) => set({ description: e.target.value }) })),
        h(SelectField, { label: 'Agent', value: draft.profileId, options: profileOptions, disabled: busy, onChange: (v) => set({ profileId: v, model: '', reasoningEffort: '', fast: undefined, modelConfig: {} }) }),
        h(SelectField, { label: '模型', value: draft.model, options: modelOptions, disabled: busy || loading, onChange: (v) => set({ model: v, reasoningEffort: '', fast: undefined, modelConfig: {} }) }),
        h(SelectField, { label: '权限上限', value: draft.permissionCeiling, disabled: busy,
          options: [{ value: '', label: '继承上限' }, ...['plan', 'default', 'acceptEdits', 'bypassPermissions'].map(value => ({ value, label: value }))],
          onChange: permissionCeiling => set({ permissionCeiling }) }),
        h(SelectField, { label: '只读', value: draft.readOnly, disabled: busy,
          options: [{ value: '', label: '未设置' }, { value: 'true', label: '开启' }, { value: 'false', label: '关闭' }],
          onChange: readOnly => set({ readOnly }) }),
        ...[['maxDepth', '最大嵌套深度', 8], ['maxChildren', '同职责最大活跃子会话数', 64]].map(([key, label, max]) =>
          h('label', { key, className: 'kode-field' }, h('span', null, label),
            h('input', { type: 'number', min: 1, max, step: 1, value: draft[key], disabled: busy,
              onChange: event => set({ [key]: event.target.value }) }))),
        showEffort ? h(SelectField, { label: '推理强度', value: draft.reasoningEffort, options: effortOptions, disabled: busy, onChange: (v) => set({ reasoningEffort: v }) }) : null,
        fastCap ? h('div', { className: 'kode-default-fast' }, h('span', null, 'Fast'), h(FastSwitch, { checked: Boolean(draft.fast ?? fastCap.defaultEnabled), disabled: busy, onChange: (fast) => set({ fast }) })) : null,
        ...configOptions.map((parameter) => {
          const currentValue = draftConfig[parameter.id] ?? parameter.defaultValue ?? ''
          const parameterOptions = keep((parameter.options || []).map((opt) => ({ value: opt.value, label: opt.name ?? opt.value })), draftConfig[parameter.id], kodeT('{value}（不可用）', { value: draftConfig[parameter.id] }))
          return h(SelectField, {
            key: parameter.id,
            label: parameter.name ?? parameter.id,
            value: currentValue,
            disabled: busy || (parameter.options?.length ?? 0) < 2,
            options: parameterOptions,
            onChange: (value) => set({ modelConfig: Object.assign({}, draftConfig, { [parameter.id]: value }) }),
          })
        }),
        warn.length ? h('div', { className: 'kode-field', role: 'alert' },
          h('span', null, warn.join('')),
          modelError ? h(Button, { variant: 'outline', type: 'button', disabled: busy || loading, onClick: () => store.load(true) }, '重试') : null) : null,
        h('div', { className: 'kode-settings-footer' },
          !isNew ? (confirm
            ? h(React.Fragment, null,
              h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => onRemove(role) }, '确认删除'),
              h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => setConfirm(false) }, '取消删除'))
            : h(Button, { variant: 'outline', className: 'kode-delete', type: 'button', disabled: busy, onClick: () => setConfirm(true) }, '删除')) : null,
          h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: onCancel }, '取消'),
          h(Button, { variant: 'primary', type: 'submit', disabled: !canSave }, '保存职责'))))
  }
  function DelegationRoleToggle({ label, checked, disabled, onChange }) {
    return h('label', { className: 'kode-package-toggle' },
      h('input', { type: 'checkbox', role: 'switch', 'aria-label': label, checked, disabled, onChange: e => onChange(e.target.checked) }))
  }
  function DelegationTriggerSettings({ slots, embedded = false }) {
    const DELEGATION_AUTO_SCOPES = [
      { value: 'partners', label: '仅伙伴' },
      { value: 'explicit', label: '仅显式触发' },
      { value: 'all', label: '全部顶层会话' },
    ]
    const DELEGATION_AUTO_SCOPE_NOTES = {
      partners: '仅伙伴会话自动应用委派触发规则，普通会话默认直接对话；仍可随时手动委派。',
      explicit: '不自动注入委派触发规则，所有会话默认直接对话；仅在明确要求委派或伙伴独立开启时触发。',
      all: '所有顶层会话每轮都会自动应用委派触发规则（子会话除外）。',
    }
    const { data, busy, error, recoveryNeeded, update } = useIntegrationSettings('local')
    const prompt = data?.settings.delegation_trigger_prompt
    const defaultPrompt = data?.delegationTrigger?.defaultPrompt
    const rawAutoScope = data?.settings?.delegation_auto_scope
    const hasAutoScope = typeof rawAutoScope === 'string' && Object.hasOwn(DELEGATION_AUTO_SCOPE_NOTES, rawAutoScope)
    const autoScope = hasAutoScope ? rawAutoScope : 'partners'
    const scopeNote = DELEGATION_AUTO_SCOPE_NOTES[autoScope]
    const triggerNote = !hasAutoScope || autoScope === 'all'
      ? '决定何时按职责委派。保存后，新任务和运行中插入的用户指令都会使用新规则。'
      : autoScope === 'explicit'
        ? '当前全局已设为「仅显式触发」；下方规则仅由独立开启委派的伙伴继承，职责列表仍可用于手动委派。'
        : '决定伙伴会话何时按职责自动委派。普通会话默认直接对话，保存后立即生效。'
    const parts = [
      !data && !error && h(SkeletonRows, { label: '正在读取委派触发规则', control: 'button', note: true }),
      data && h('div', { className: 'kode-settings-card' },
        hasAutoScope && h('div', { className: 'kode-integration-row kode-bot-memory-row' },
          h('span', { className: 'kode-bot-row-copy' },
            h('strong', null, '自动委派范围'),
            h('span', { className: 'kode-config-note' }, scopeNote)),
          h('div', { className: 'kode-segmented kode-bot-segmented', role: 'radiogroup', 'aria-label': '自动委派范围' },
            ...DELEGATION_AUTO_SCOPES.map(option => {
              const selected = option.value === autoScope
              return h('button', {
                key: option.value,
                type: 'button',
                role: 'radio',
                'aria-checked': selected,
                'aria-selected': selected,
                disabled: busy,
                onClick: () => {
                  if (!selected) void update({ action: 'configure', settings: { delegation_auto_scope: option.value } })
                },
              }, option.label)
            }))),
        h('div', { className: 'kode-settings-card-padded' },
          typeof prompt === 'string' && typeof defaultPrompt === 'string'
            ? h(SessionRuleSettings, { setting: 'delegation_trigger_prompt', labelId: 'kode-delegation-trigger-label',
              title: '委派触发规则', editTitle: '编辑委派触发规则', prompt, defaultPrompt, busy, update,
              note: triggerNote,
              editHint: ' ' + kodeT('用自然语言说明何时委派，以及哪些情况由当前会话处理。'),
            })
            : h(React.Fragment, null,
              h('strong', null, '委派触发规则'),
              h('p', { className: 'kode-config-note' }, '更新 Kode 服务后即可设置。'),
              h(ServiceRecoveryLink, { host: 'local', slots })))),
      h(Failure, { text: error }), recoveryNeeded && h(ServiceRecoveryLink, { host: 'local', slots }),
    ]
    if (embedded) return h(React.Fragment, null, ...parts)
    return h('div', { className: 'kode-settings-group', 'aria-label': '委派触发规则' },
      h(SettingsTitle, { icon: IconChecklistOutlineRegular }, '委派触发规则'),
      ...parts)
  }
  async function fetchGlobalDelegationConfig(signal) {
    const reqInit = { method: 'GET', credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }
    const [rolesData, intData] = await Promise.all([
      fetchHost('/api/kode/delegation-roles', reqInit, 'local')
        .then(async res => (res.ok ? await parseHostJson(res) : null))
        .catch(() => null),
      fetchHost('/api/kode/integrations', reqInit, 'local')
        .then(async res => (res.ok ? await parseHostJson(res) : null))
        .catch(() => null),
    ])
    const roles = Array.isArray(rolesData?.roles)
      ? rolesData.roles.map(role => ({
          ...role,
          ...(role?.modelConfig && typeof role.modelConfig === 'object' ? { modelConfig: { ...role.modelConfig } } : {}),
        }))
      : null
    const rawPrompt = typeof intData?.settings?.delegation_trigger_prompt === 'string'
      ? intData.settings.delegation_trigger_prompt.trim()
      : ''
    const defaultPrompt = typeof intData?.delegationTrigger?.defaultPrompt === 'string'
      ? intData.delegationTrigger.defaultPrompt.trim()
      : ''
    return {
      roles,
      triggerPrompt: rawPrompt || null,
      defaultTriggerPrompt: defaultPrompt || null,
      autoScope: typeof intData?.settings?.delegation_auto_scope === 'string' ? intData.settings.delegation_auto_scope : undefined,
      messagingEnabled: typeof intData?.settings?.messaging_enabled === 'boolean' ? intData.settings.messaging_enabled : undefined,
    }
  }
  function renderDelegationRoleRow({ role, profiles, profilesLoaded, editingRole, blocked, avatarRules, avatarLibrary, onToggle, onEditToggle, onSave, onRemove, onCancel }) {
    const cliName = (id) => {
      const p = (profiles || []).find((x) => x.id === id)
      return p ? p.name || p.id : id || '未指定 CLI'
    }
    const profileMissing = Boolean(profilesLoaded) && !(profiles || []).some(profile => profile.id === role.profileId)
    const normalized = normalizeDelegationSelection(role)
    // Reuse a completed editor scan; opening the tab must not start every CLI.
    const scanned = normalized.model && (directory(undefined, 'local', true, role.profileId, normalized.model).getSnapshot().data
      || (role.model && role.model !== normalized.model && directory(undefined, 'local', true, role.profileId, role.model).getSnapshot().data))
    const model = scanned?.models?.find(item => item.id === normalized.model) ?? scanned?.models?.find(item => item.id === role.model)
    const configEntries = Object.entries(normalized.modelConfig ?? {}).filter(([, value]) => value != null && value !== '')
    const configMissing = Boolean(model && configEntries.some(([key, value]) => {
      const parameter = model.modelConfigOptions?.find(item => item.id === key)
      return !parameter || !parameter.options?.some(opt => opt.value === value)
    }))
    const modelMissing = scanned && !scanned.modelError && (!model
      || (normalized.reasoningEffort && !model.reasoningEfforts?.some(item => item.id === normalized.reasoningEffort))
      || configMissing)
    const avatarProfile = delegationRoleAvatarProfile(role.profileId, normalized.model, profiles, avatarRules?.rules, avatarLibrary?.avatars)
    const matchedAvatarName = avatarProfile?.avatar?.name || (typeof avatarProfile?.avatar?.id === 'string' && avatarProfile.avatar.id.startsWith('gallery/') ? avatarProfile.avatar.id.slice('gallery/'.length) : '')
    return h('li', { key: role.id, className: 'kode-agent-row' },
      h('div', { className: 'kode-delegation-row' },
        h('div', { className: 'kode-agent-row-head kode-delegation-header-row' },
          h('div', { className: 'kode-delegation-title-group' },
            typeof AgentAvatar !== 'undefined' && AgentAvatar && h('span', { className: 'kode-delegation-avatar kode-delegation-avatar--inline', 'aria-hidden': true },
              h(AgentAvatar, { profile: avatarProfile, host: 'local', size: 24 })),
            h('strong', { className: 'kode-agent-name' }, role.name),
            matchedAvatarName && h('span', { className: 'kode-delegation-avatar-pill' }, matchedAvatarName)),
          h('div', { className: 'kode-agent-row-actions' },
            h(DelegationRoleToggle, { label: kodeT('启用{name}', { name: role.name }), checked: role.enabled !== false, disabled: blocked, onChange: onToggle }),
            h(Button, { size: 'sm', variant: 'outline', 'aria-label': editingRole ? kodeT('收起{name}', { name: role.name }) : kodeT('编辑{name}', { name: role.name }),
              'aria-expanded': editingRole, disabled: blocked, onClick: onEditToggle }, editingRole ? '收起' : '编辑'))),
        h('div', { className: 'kode-agent-version-identity kode-delegation-identity' },
          role.description && h('span', { className: 'kode-config-note' }, role.description),
          h('span', { className: 'kode-agent-version-line' },
            h(SettingsTag, null, cliName(role.profileId)),
            normalized.model && h(SettingsTag, { tone: 'version' }, normalized.model),
            normalized.reasoningEffort && h(SettingsTag, null, normalized.reasoningEffort),
            normalized.fast === true && h(SettingsTag, { tone: 'info' }, 'Fast'),
            ...configEntries.map(([key, value]) => {
              const parameter = model?.modelConfigOptions?.find(item => item.id === key)
              const option = parameter?.options?.find(opt => opt.value === value)
              return h(SettingsTag, { key: 'cfg:' + key }, option?.name ?? value)
            }),
            (profileMissing || modelMissing) && h(SettingsTag, { tone: 'warning' }, '需修复')))),
      editingRole && h(DelegationRoleEditor, {
        key: role.id, role, profiles, busy: blocked, isNew: false,
        onSave, onRemove, onCancel,
      }))
  }
  function DelegationRolesEditorList({ roles = [], profiles = [], profilesLoaded = true, busy = false, emptyText = '暂无委派职责', onChange }) {
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    const [editing, setEditing] = useState(null)
    const [draft, setDraft] = useState(null)
    const upsert = (role) => {
      const has = roles.some(r => r.id === role.id)
      const next = has ? roles.map(r => r.id === role.id ? { ...role, enabled: r.enabled } : r) : [...roles, role]
      onChange(next)
      setEditing(null)
      setDraft(null)
      return true
    }
    const remove = (id) => {
      onChange(roles.filter(r => r.id !== id))
      setEditing(null)
      return true
    }
    return h(React.Fragment, null,
      h('div', { className: 'kode-settings-card kode-agent-list-card' },
        roles.length
          ? h('ul', { className: 'kode-agent-rows' }, roles.map(role => renderDelegationRoleRow({
            role,
            profiles,
            profilesLoaded,
            editingRole: editing === role.id,
            blocked: busy,
            avatarRules,
            avatarLibrary,
            onToggle: enabled => onChange(roles.map(item => item.id === role.id ? { ...item, enabled } : item)),
            onEditToggle: () => { setDraft(null); setEditing(editing === role.id ? null : role.id) },
            onSave: upsert,
            onRemove: () => remove(role.id),
            onCancel: () => setEditing(null),
          })))
          : h('p', { className: 'kode-config-note' }, emptyText)),
      h(SettingsAddButton, {
        disabled: busy || !!draft || !profiles.length || roles.length >= 64,
        onClick: () => { setEditing(null); setDraft({ id: crypto.randomUUID(), name: '', description: '', profileId: profiles[0]?.id || '', enabled: true }) },
      }, '添加职责'),
      draft && h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-agent-row-head' }, h('strong', { className: 'kode-agent-version-identity' }, '新职责'),
          h(DelegationRoleToggle, { label: '启用新职责', checked: draft.enabled, disabled: busy,
            onChange: enabled => setDraft(value => ({ ...value, enabled })) })),
        h(DelegationRoleEditor, { key: draft.id, role: draft, profiles, busy, isNew: true,
          onSave: upsert, onCancel: () => setDraft(null) })))
  }
  function DelegationSettingsBody({ slots } = {}) {
    const reg = directory(undefined, 'local', true)
    const snap = useSyncExternalStore(reg.subscribe, reg.getSnapshot)
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    if (typeof useBotsData === 'function') useBotsData()
    const profiles = (snap.data && snap.data.profiles) || []
    const [st, setSt] = useState({ roles: [], loading: true, error: '', stale: false, busy: false })
    const [editing, setEditing] = useState(null)
    const [draft, setDraft] = useState(null)
    const guard = useRef(false)
    const rev = useRef(null)
    const active = useRef(null)

    const apply = (d) => {
      if (!Number.isSafeInteger(d?.revision) || !Array.isArray(d.roles)) throw new Error('职责配置读取失败，请重试。')
      rev.current = d.revision
      setSt((s) => ({ ...s, roles: d.roles || [], loading: false, error: '', stale: false }))
    }

    const load = async () => {
      const ticket = active.current
      rev.current = null
      setEditing(null)
      setDraft(null)
      setSt((s) => ({ ...s, loading: true, error: '', stale: false }))
      try {
        const res = await fetchHost('/api/kode/delegation-roles', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: ticket.signal }, 'local')
        const result = await parseHostJson(res)
        if (ticket.signal.aborted) return
        if (!res.ok) throw new Error(result?.error || '读取职责失败，请重试。')
        apply(result)
      } catch (e) {
        if (ticket.signal.aborted) return
        setSt((s) => ({ ...s, loading: false, error: String((e && e.message) || e) }))
      }
    }

    useEffect(() => {
      const controller = new AbortController()
      active.current = controller
      void reg.load()
      void load()
      return () => controller.abort()
    }, [reg])

    const save = async (next) => {
      if (guard.current || st.stale || st.loading || rev.current === null || !active.current || active.current.signal.aborted) return false
      const ticket = active.current
      guard.current = true
      setSt((s) => ({ ...s, busy: true, error: '' }))
      try {
        const res = await fetchHost('/api/kode/delegation-roles', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: ticket.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedRevision: rev.current, roles: next }),
        }, 'local')
        const result = await parseHostJson(res)
        if (ticket.signal.aborted) return false
        if (res.status === 409) {
          setSt((s) => ({ ...s, stale: true }))
          return false
        }
        if (!res.ok) throw new Error(result?.error || '保存职责失败，请重试。')
        apply(result)
        return true
      } catch (e) {
        if (ticket.signal.aborted) return false
        setSt((s) => ({ ...s, error: String((e && e.message) || e) }))
        return false
      } finally {
        guard.current = false
        if (!ticket.signal.aborted) setSt((s) => ({ ...s, busy: false }))
      }
    }

    const upsert = async (role) => {
      const has = st.roles.some(r => r.id === role.id)
      const ok = await save(has ? st.roles.map(r => r.id === role.id ? { ...role, enabled: r.enabled } : r) : [...st.roles, role])
      if (ok) { setEditing(null); setDraft(null); }
      return ok
    }
    const remove = async (id) => {
      const ok = await save(st.roles.filter((r) => r.id !== id))
      if (ok) setEditing(null)
      return ok
    }

    const { roles, loading, error, stale, busy } = st
    const blocked = busy || stale || rev.current === null

    const row = role => renderDelegationRoleRow({
      role,
      profiles,
      profilesLoaded: Boolean(snap.data),
      editingRole: editing === role.id,
      blocked,
      avatarRules,
      avatarLibrary,
      onToggle: enabled => save(roles.map(item => item.id === role.id ? { ...item, enabled } : item)),
      onEditToggle: () => { setDraft(null); setEditing(editing === role.id ? null : role.id) },
      onSave: upsert,
      onRemove: () => remove(role.id),
      onCancel: () => setEditing(null),
    })
    return h('section', { className: 'kode-agent-settings', 'aria-label': '会话委派' },
      h('div', { className: 'kode-settings-group', 'aria-label': '委派触发与职责' },
        h(SettingsTitle, { icon: IconHubOutlineRegular, note: '定义何时拆派给子会话，并为每类职责指定执行 Agent 与模型参数。' }, '委派触发与职责'),
        h(DelegationTriggerSettings, { slots, embedded: true }),
        loading ? h(SkeletonRows, { label: '正在读取职责', rows: 2 }) : h(React.Fragment, null,
          (error || stale || snap.error) && h(React.Fragment, null,
            h(Failure, { text: stale ? '职责配置已更新，请重新加载后编辑。' : error || snap.error }),
            h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => { void reg.load(true); void load() } }, '重新加载')),
          rev.current !== null && h('div', { className: 'kode-settings-card kode-agent-list-card' },
            roles.length ? h('ul', { className: 'kode-agent-rows' }, roles.map(row))
              : h('p', { className: 'kode-config-note' }, '暂无委派职责'))),
        h(SettingsAddButton, {
          disabled: loading || blocked || !!draft || !profiles.length || roles.length >= 64,
          onClick: () => { setEditing(null); setDraft({ id: crypto.randomUUID(), name: '', description: '', profileId: profiles[0]?.id || '', enabled: true }) },
        }, '添加职责')),
      draft && h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-agent-row-head' }, h('strong', { className: 'kode-agent-version-identity' }, '新职责'),
          h(DelegationRoleToggle, { label: '启用新职责', checked: draft.enabled, disabled: blocked,
            onChange: enabled => setDraft(value => ({ ...value, enabled })) })),
        h(DelegationRoleEditor, { key: draft.id, role: draft, profiles, busy: blocked, isNew: true,
          onSave: upsert, onCancel: () => setDraft(null) })))
  }
