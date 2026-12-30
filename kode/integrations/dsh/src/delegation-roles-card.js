// Shared between the inlined DSH classic-script client (`src/agent-client/delegation-roles-card.js`)
// and ES module unit / headless Chrome tests (`test/delegation-roles-card.test.js`).
// Keep `createDelegationRolesProposalKit` completely self-contained for `.toString()` injection.

export function createDelegationRolesProposalKit() {
  const VALID_ID = /^[a-zA-Z0-9._:-]{1,160}$/
  const MAX_ROLES = 64
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
  const VALID_CEILINGS = new Set(['plan', 'default', 'acceptEdits', 'bypassPermissions'])
  const VALID_TARGET_KINDS = new Set(['agent', 'bot'])
  const VALID_BOT_MODES = new Set(['child', 'main'])
  const VALID_OPS = new Set(['create', 'update', 'delete'])

  const ENVELOPE_ALIASES = Object.assign(Object.create(null), {
    version: 'version',
    scope: 'scope',
    botId: 'botId',
    bot_id: 'botId',
    baseRevision: 'baseRevision',
    base_revision: 'baseRevision',
    title: 'title',
    enabled: 'enabled',
    triggerPrompt: 'triggerPrompt',
    trigger_prompt: 'triggerPrompt',
    delegation: 'delegation',
    operations: 'operations',
  })

  const BOT_DELEGATION_ALIASES = Object.assign(Object.create(null), {
    enabled: 'enabled',
    triggerPrompt: 'triggerPrompt',
    trigger_prompt: 'triggerPrompt',
  })

  const BOT_STORAGE_FIELDS = [
    'id', 'name', 'avatar', 'banner', 'persona', 'tagline', 'skills', 'template',
    'outbound', 'backend_key', 'model', 'permission_ceiling', 'default_cwd',
    'workspaces', 'auto_workspace_binding', 'dismissed_workspaces', 'main_session',
    'pinned', 'pinned_at', 'policies', 'delegation', 'memory', 'evolution', 'created_at', 'updated_at',
  ]

  const OP_ALIASES = Object.assign(Object.create(null), {
    op: 'op',
    roleId: 'roleId',
    role_id: 'roleId',
    role: 'role',
    patch: 'patch',
  })

  const ROLE_FIELD_ALIASES = Object.assign(Object.create(null), {
    id: 'id',
    roleId: 'id',
    role_id: 'id',
    name: 'name',
    description: 'description',
    targetKind: 'targetKind',
    target_kind: 'targetKind',
    profileId: 'profileId',
    profile_id: 'profileId',
    model: 'model',
    reasoningEffort: 'reasoningEffort',
    reasoning_effort: 'reasoningEffort',
    fast: 'fast',
    modelConfig: 'modelConfig',
    model_config: 'modelConfig',
    botId: 'botId',
    bot_id: 'botId',
    botSessionMode: 'botSessionMode',
    bot_session_mode: 'botSessionMode',
    enabled: 'enabled',
    permissionCeiling: 'permissionCeiling',
    permission_ceiling: 'permissionCeiling',
    readOnly: 'readOnly',
    read_only: 'readOnly',
    maxDepth: 'maxDepth',
    max_depth: 'maxDepth',
    maxChildren: 'maxChildren',
    max_children: 'maxChildren',
  })

  const CLEARABLE_PATCH_FIELDS = new Set([
    'model', 'reasoningEffort', 'fast', 'modelConfig',
    'permissionCeiling', 'readOnly', 'maxDepth', 'maxChildren',
  ])

  const CEILING_LABELS = Object.assign(Object.create(null), {
    plan: 'plan（只读规划）',
    default: 'default（每次确认）',
    acceptEdits: 'acceptEdits（自动编辑）',
    bypassPermissions: 'bypassPermissions（完全放开）',
  })

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  }

  function ownKeysSafe(obj) {
    const names = Object.getOwnPropertyNames(obj)
    for (const key of names) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error('提案包含非法的对象原型键，已拒绝解析。')
      if (key === 'fallback') throw new Error('委派职责不支持 fallback 回退字段，请让对话移除后重新生成。')
    }
    return names
  }

  function mapAliasedObject(raw, aliasMap, contextLabel) {
    if (!isPlainObject(raw)) throw new Error(`${contextLabel}必须是 JSON 对象。`)
    const keys = ownKeysSafe(raw)
    const out = Object.create(null)
    for (const key of keys) {
      const canonical = aliasMap[key]
      if (!canonical) throw new Error(`${contextLabel}包含不支持的字段：${key}`)
      if (Object.hasOwn(out, canonical) && out[canonical] !== raw[key]) {
        throw new Error(`${contextLabel}重复指定了冲突字段：${key}`)
      }
      out[canonical] = raw[key]
    }
    return out
  }

  function normalizeText(raw, max, label, multiline = false) {
    if (typeof raw !== 'string') throw new Error(`${label}必须是文本。`)
    const value = raw.trim()
    if (!value || [...value].length > max) throw new Error(`${label}须为 1 至 ${max} 个字符。`)
    const plainText = multiline ? value.replace(/[\n\r\t]/g, '') : value
    if (/\p{Cc}/u.test(plainText)) throw new Error(`${label}包含无效控制字符。`)
    return value
  }

  function normalizeOptionalModelConfig(raw) {
    if (raw === undefined) return undefined
    if (!isPlainObject(raw)) throw new Error('modelConfig 必须是键值对对象。')
    const keys = ownKeysSafe(raw)
    const out = {}
    for (const key of keys) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error(`modelConfig 字段名无效：${key}`)
      const value = raw[key]
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed || trimmed.length > 128 || /\p{Cc}/u.test(trimmed)) throw new Error(`modelConfig.${key} 值无效。`)
        out[key] = trimmed
      } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        out[key] = value
      } else {
        throw new Error(`modelConfig.${key} 仅支持字符串、布尔值或数字。`)
      }
    }
    return Object.keys(out).length ? out : undefined
  }

  function normalizeRoleFields(raw, { isPatch = false } = {}) {
    const mapped = mapAliasedObject(raw, ROLE_FIELD_ALIASES, isPatch ? '职责补丁' : '职责定义')
    const out = {}
    if (Object.hasOwn(mapped, 'id') && mapped.id !== undefined) {
      if (isPatch) throw new Error('修改补丁不支持直接变更 roleId，请使用外层 roleId 指定目标。')
      if (typeof mapped.id !== 'string' || !VALID_ID.test(mapped.id.trim())) throw new Error('职责标识（id）格式无效。')
      out.id = mapped.id.trim()
    }
    if (Object.hasOwn(mapped, 'name') && mapped.name !== undefined) {
      out.name = normalizeText(mapped.name, 80, '职责名称', false)
    }
    if (Object.hasOwn(mapped, 'description') && mapped.description !== undefined) {
      out.description = normalizeText(mapped.description, 1000, '职责描述', true)
    }
    if (Object.hasOwn(mapped, 'targetKind') && mapped.targetKind !== undefined) {
      if (typeof mapped.targetKind !== 'string' || !VALID_TARGET_KINDS.has(mapped.targetKind)) {
        throw new Error('targetKind 必须是 agent 或 bot。')
      }
      out.targetKind = mapped.targetKind
    }
    if (Object.hasOwn(mapped, 'profileId') && mapped.profileId !== undefined) {
      if (isPatch && mapped.profileId === null) {
        out.profileId = null
      } else if (typeof mapped.profileId === 'string' && VALID_ID.test(mapped.profileId.trim())) {
        out.profileId = mapped.profileId.trim()
      } else {
        throw new Error('profileId 格式无效。')
      }
    }
    if (Object.hasOwn(mapped, 'botId') && mapped.botId !== undefined) {
      if (isPatch && mapped.botId === null) {
        out.botId = null
      } else if (typeof mapped.botId === 'string' && VALID_ID.test(mapped.botId.trim())) {
        out.botId = mapped.botId.trim()
      } else {
        throw new Error('botId 格式无效。')
      }
    }
    if (Object.hasOwn(mapped, 'botSessionMode') && mapped.botSessionMode !== undefined) {
      if (isPatch && mapped.botSessionMode === null) {
        out.botSessionMode = null
      } else if (typeof mapped.botSessionMode === 'string' && VALID_BOT_MODES.has(mapped.botSessionMode)) {
        out.botSessionMode = mapped.botSessionMode
      } else {
        throw new Error('botSessionMode 必须是 child 或 main。')
      }
    }
    if (Object.hasOwn(mapped, 'model') && mapped.model !== undefined) {
      if (mapped.model === null || mapped.model === '') {
        if (isPatch) out.model = null
      } else {
        out.model = normalizeText(mapped.model, 256, '模型', false)
      }
    }
    if (Object.hasOwn(mapped, 'reasoningEffort') && mapped.reasoningEffort !== undefined) {
      if (mapped.reasoningEffort === null || mapped.reasoningEffort === '') {
        if (isPatch) out.reasoningEffort = null
      } else {
        out.reasoningEffort = normalizeText(mapped.reasoningEffort, 64, '推理强度', false)
      }
    }
    if (Object.hasOwn(mapped, 'fast') && mapped.fast !== undefined) {
      if (isPatch && mapped.fast === null) out.fast = null
      else if (typeof mapped.fast === 'boolean') out.fast = mapped.fast
      else throw new Error('fast 必须是布尔值。')
    }
    if (Object.hasOwn(mapped, 'modelConfig') && mapped.modelConfig !== undefined) {
      if (isPatch && mapped.modelConfig === null) out.modelConfig = null
      else {
        const cfg = normalizeOptionalModelConfig(mapped.modelConfig)
        if (cfg !== undefined) out.modelConfig = cfg
        else if (isPatch) out.modelConfig = null
      }
    }
    if (Object.hasOwn(mapped, 'enabled') && mapped.enabled !== undefined) {
      if (typeof mapped.enabled !== 'boolean') throw new Error('enabled 必须是布尔值。')
      out.enabled = mapped.enabled
    }
    if (Object.hasOwn(mapped, 'permissionCeiling') && mapped.permissionCeiling !== undefined) {
      if (isPatch && mapped.permissionCeiling === null) out.permissionCeiling = null
      else if (typeof mapped.permissionCeiling === 'string' && VALID_CEILINGS.has(mapped.permissionCeiling)) {
        out.permissionCeiling = mapped.permissionCeiling
      } else throw new Error('permissionCeiling 无效。')
    }
    if (Object.hasOwn(mapped, 'readOnly') && mapped.readOnly !== undefined) {
      if (isPatch && mapped.readOnly === null) out.readOnly = null
      else if (typeof mapped.readOnly === 'boolean') out.readOnly = mapped.readOnly
      else throw new Error('readOnly 必须是布尔值。')
    }
    for (const [key, limit] of [['maxDepth', 8], ['maxChildren', 64]]) {
      if (!Object.hasOwn(mapped, key) || mapped[key] === undefined) continue
      if (isPatch && mapped[key] === null) { out[key] = null; continue }
      if (!Number.isInteger(mapped[key]) || mapped[key] < 1 || mapped[key] > limit) {
        throw new Error(`${key} 须为 1 至 ${limit} 的整数。`)
      }
      out[key] = mapped[key]
    }
    return out
  }

  function normalizeOptionalTriggerPrompt(raw) {
    if (raw === null) return null
    if (typeof raw !== 'string') throw new Error('triggerPrompt 必须是文本或 null。')
    const trimmed = raw.trim()
    if (!trimmed) return null
    return normalizeText(trimmed, 4000, '触发规则提示词', true)
  }

  function formatBotDelegationMode(value) {
    if (value === true) return '独立开启'
    if (value === false) return '停用委派'
    return '跟随全局'
  }

  function pickStoredBotFields(bot) {
    const out = {}
    if (!bot || typeof bot !== 'object') return out
    for (const key of BOT_STORAGE_FIELDS) {
      if (Object.hasOwn(bot, key) && bot[key] !== undefined) out[key] = bot[key]
    }
    return out
  }

  function parseProposalOperations(rawOperations) {
    return rawOperations.map((rawOp, index) => {
      const mapped = mapAliasedObject(rawOp, OP_ALIASES, `第 ${index + 1} 项操作`)
      const op = typeof mapped.op === 'string' ? mapped.op.trim().toLowerCase() : ''
      if (!VALID_OPS.has(op)) throw new Error(`第 ${index + 1} 项操作类型无效：${String(mapped.op ?? '')}`)
      let outerId = ''
      if (Object.hasOwn(mapped, 'roleId') && mapped.roleId !== undefined && mapped.roleId !== null) {
        if (typeof mapped.roleId !== 'string' || !VALID_ID.test(mapped.roleId.trim())) {
          throw new Error(`第 ${index + 1} 项操作的 roleId 格式无效。`)
        }
        outerId = mapped.roleId.trim()
      }

      if (op === 'create') {
        if (Object.hasOwn(mapped, 'patch')) throw new Error(`第 ${index + 1} 项新增操作不允许包含 patch 字段。`)
        if (!isPlainObject(mapped.role)) throw new Error(`第 ${index + 1} 项新增操作缺少 role 对象。`)
        const role = normalizeRoleFields(mapped.role, { isPatch: false })
        if (outerId && role.id && outerId !== role.id) {
          throw new Error(`第 ${index + 1} 项新增操作的外层 roleId「${outerId}」与 role.id「${role.id}」不一致。`)
        }
        const roleId = role.id || outerId
        if (!roleId) throw new Error(`第 ${index + 1} 项新增操作缺少职责标识（id）。`)
        role.id = roleId
        if (!role.name) throw new Error(`新增职责「${roleId}」缺少名称（name）。`)
        if (!role.description) throw new Error(`新增职责「${roleId}」缺少描述（description）。`)
        if (role.enabled === undefined) role.enabled = true
        const targetKind = role.targetKind ?? (role.botId && !role.profileId ? 'bot' : 'agent')
        role.targetKind = targetKind
        if (targetKind === 'bot') {
          if (!role.botSessionMode) role.botSessionMode = 'child'
        }
        return {
          key: `${index}:create:${roleId}`,
          index,
          op: 'create',
          roleId,
          role,
        }
      }

      if (op === 'update') {
        if (Object.hasOwn(mapped, 'role')) throw new Error(`第 ${index + 1} 项修改操作不允许包含 role 字段。`)
        if (!outerId) throw new Error(`第 ${index + 1} 项修改操作缺少 roleId。`)
        if (!isPlainObject(mapped.patch)) throw new Error(`修改职责「${outerId}」缺少 patch 对象。`)
        const patch = normalizeRoleFields(mapped.patch, { isPatch: true })
        if (Object.keys(patch).length === 0) throw new Error(`修改职责「${outerId}」的 patch 不能为空。`)
        return {
          key: `${index}:update:${outerId}`,
          index,
          op: 'update',
          roleId: outerId,
          patch,
        }
      }

      // delete
      if (Object.hasOwn(mapped, 'role') || Object.hasOwn(mapped, 'patch')) {
        throw new Error(`第 ${index + 1} 项删除操作不允许包含 role 或 patch 字段。`)
      }
      if (!outerId) throw new Error(`第 ${index + 1} 项删除操作缺少 roleId。`)
      return {
        key: `${index}:delete:${outerId}`,
        index,
        op: 'delete',
        roleId: outerId,
      }
    })
  }

  /** Parse and strictly validate a ```kode-delegation-roles JSON proposal block. */
  function parseDelegationRolesProposal(code) {
    let raw
    try { raw = JSON.parse(code) } catch {
      throw new Error('提案数据不是有效的 JSON，请让对话重新输出委派职责提案卡。')
    }
    const env = mapAliasedObject(raw, ENVELOPE_ALIASES, '委派职责提案')
    const version = env.version === undefined ? 1 : env.version
    if (version !== 1) throw new Error(`不支持的提案版本：${String(version)}，当前仅支持 version: 1。`)
    const scope = env.scope === undefined ? 'global' : env.scope
    if (scope !== 'global' && scope !== 'bot') {
      throw new Error('不支持的作用域（scope），仅支持 "global" 或 "bot"。')
    }
    let baseRevision = null
    if (env.baseRevision !== undefined && env.baseRevision !== null) {
      if (!Number.isSafeInteger(env.baseRevision) || env.baseRevision < 0) {
        throw new Error('baseRevision 必须是非负整数。')
      }
      baseRevision = env.baseRevision
    }
    const title = env.title !== undefined && env.title !== null
      ? normalizeText(env.title, 120, '提案标题', false)
      : ''

    if (scope === 'global') {
      if (
        (Object.hasOwn(env, 'botId') && env.botId !== undefined)
        || (Object.hasOwn(env, 'enabled') && env.enabled !== undefined)
        || (Object.hasOwn(env, 'triggerPrompt') && env.triggerPrompt !== undefined)
        || (Object.hasOwn(env, 'delegation') && env.delegation !== undefined)
      ) {
        throw new Error('全局作用域（scope: "global"）不支持 botId / enabled / triggerPrompt / delegation 字段，如需修改单伙伴配置请设置 scope: "bot"。')
      }
      if (!Array.isArray(env.operations) || env.operations.length === 0) {
        throw new Error('提案缺少有效的 operations 变更列表（至少 1 项操作）。')
      }
      if (env.operations.length > MAX_ROLES) {
        throw new Error(`单次提案最多包含 ${MAX_ROLES} 项操作。`)
      }
      return {
        version: 1,
        scope: 'global',
        baseRevision,
        title,
        operations: parseProposalOperations(env.operations),
      }
    }

    // scope === 'bot'
    if (typeof env.botId !== 'string' || !VALID_ID.test(env.botId.trim())) {
      throw new Error('伙伴作用域（scope: "bot"）必须指定有效的 botId。')
    }
    const botId = env.botId.trim()

    let resetToGlobal = false
    let nestedDelegation = null
    if (Object.hasOwn(env, 'delegation') && env.delegation !== undefined) {
      if (env.delegation === null) {
        resetToGlobal = true
      } else if (isPlainObject(env.delegation)) {
        nestedDelegation = mapAliasedObject(env.delegation, BOT_DELEGATION_ALIASES, '伙伴委派配置')
      } else {
        throw new Error('delegation 必须是 JSON 对象或 null（重置为继承全局）。')
      }
    }

    const hasTopEnabled = Object.hasOwn(env, 'enabled') && env.enabled !== undefined
    const hasNestedEnabled = Boolean(nestedDelegation && Object.hasOwn(nestedDelegation, 'enabled') && nestedDelegation.enabled !== undefined)
    let hasEnabled = false
    let enabled
    if (hasTopEnabled || hasNestedEnabled) {
      const topVal = hasTopEnabled ? env.enabled : undefined
      const nestedVal = hasNestedEnabled ? nestedDelegation.enabled : undefined
      if (hasTopEnabled && hasNestedEnabled && topVal !== nestedVal) {
        throw new Error('提案在顶层与 delegation 中重复指定了冲突的 enabled 值。')
      }
      const rawEnabled = hasTopEnabled ? topVal : nestedVal
      if (rawEnabled !== null && typeof rawEnabled !== 'boolean') {
        throw new Error('enabled 必须是布尔值或 null（跟随全局）。')
      }
      hasEnabled = true
      enabled = rawEnabled
    }

    const hasTopPrompt = Object.hasOwn(env, 'triggerPrompt') && env.triggerPrompt !== undefined
    const hasNestedPrompt = Boolean(nestedDelegation && Object.hasOwn(nestedDelegation, 'triggerPrompt') && nestedDelegation.triggerPrompt !== undefined)
    let hasTriggerPrompt = false
    let triggerPrompt
    if (hasTopPrompt || hasNestedPrompt) {
      const topVal = hasTopPrompt ? normalizeOptionalTriggerPrompt(env.triggerPrompt) : undefined
      const nestedVal = hasNestedPrompt ? normalizeOptionalTriggerPrompt(nestedDelegation.triggerPrompt) : undefined
      if (hasTopPrompt && hasNestedPrompt && topVal !== nestedVal) {
        throw new Error('提案在顶层与 delegation 中重复指定了冲突的 triggerPrompt 值。')
      }
      hasTriggerPrompt = true
      triggerPrompt = hasTopPrompt ? topVal : nestedVal
    }

    let rawOps = []
    if (Object.hasOwn(env, 'operations') && env.operations !== undefined) {
      if (!Array.isArray(env.operations)) {
        throw new Error('提案的 operations 必须是数组。')
      }
      rawOps = env.operations
    }
    if (rawOps.length > MAX_ROLES) {
      throw new Error(`单次提案最多包含 ${MAX_ROLES} 项操作。`)
    }
    if (resetToGlobal && (hasEnabled || hasTriggerPrompt || rawOps.length > 0)) {
      throw new Error('将伙伴重置为继承全局（delegation: null）时，不能同时指定 enabled、triggerPrompt 或非空 operations。')
    }

    const operations = parseProposalOperations(rawOps)
    if (!resetToGlobal && !hasEnabled && !hasTriggerPrompt && operations.length === 0) {
      throw new Error('伙伴委派提案至少需包含 1 项变更（enabled / triggerPrompt / operations 或 delegation: null）。')
    }

    return {
      version: 1,
      scope: 'bot',
      botId,
      baseRevision,
      title,
      resetToGlobal,
      ...(hasEnabled ? { enabled } : {}),
      ...(hasTriggerPrompt ? { triggerPrompt } : {}),
      operations,
    }
  }

  function cleanRoleForSubmit(role) {
    const targetKind = role.targetKind === 'bot' ? 'bot' : 'agent'
    const base = {
      id: role.id,
      name: role.name,
      description: role.description,
      enabled: role.enabled !== false,
    }
    if (role.permissionCeiling !== undefined && role.permissionCeiling !== null) base.permissionCeiling = role.permissionCeiling
    if (typeof role.readOnly === 'boolean') base.readOnly = role.readOnly
    if (Number.isInteger(role.maxDepth)) base.maxDepth = role.maxDepth
    if (Number.isInteger(role.maxChildren)) base.maxChildren = role.maxChildren

    if (targetKind === 'bot') {
      return {
        ...base,
        targetKind: 'bot',
        botId: role.botId,
        botSessionMode: role.botSessionMode === 'main' ? 'main' : 'child',
      }
    }

    const out = {
      ...base,
      targetKind: 'agent',
      profileId: role.profileId,
    }
    if (role.model) {
      out.model = role.model
      if (role.reasoningEffort) out.reasoningEffort = role.reasoningEffort
      if (typeof role.fast === 'boolean') out.fast = role.fast
      if (role.modelConfig && typeof role.modelConfig === 'object' && Object.keys(role.modelConfig).length > 0) {
        out.modelConfig = { ...role.modelConfig }
      }
    }
    return out
  }

  function applyPatchToRole(before, patch) {
    const next = { ...before }
    if (before.modelConfig && typeof before.modelConfig === 'object') {
      next.modelConfig = { ...before.modelConfig }
    }
    const prevKind = before.targetKind === 'bot' ? 'bot' : 'agent'
    const nextKind = patch.targetKind ?? (patch.botId && !patch.profileId && prevKind === 'agent' ? 'bot' : prevKind)

    for (const [key, value] of Object.entries(patch)) {
      if (value === null && (CLEARABLE_PATCH_FIELDS.has(key) || key === 'profileId' || key === 'botId' || key === 'botSessionMode')) {
        delete next[key]
      } else if (key === 'modelConfig' && value && typeof value === 'object') {
        next.modelConfig = { ...value }
      } else if (value !== undefined) {
        next[key] = value
      }
    }

    next.targetKind = nextKind
    if (nextKind === 'bot') {
      delete next.profileId
      delete next.model
      delete next.reasoningEffort
      delete next.fast
      delete next.modelConfig
      if (!next.botSessionMode) next.botSessionMode = 'child'
    } else {
      delete next.botId
      delete next.botSessionMode
      if (patch.model === null) {
        delete next.reasoningEffort
        delete next.fast
        delete next.modelConfig
      }
    }
    return next
  }

  function stableJson(value) {
    if (!value || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`
  }

  function defaultIsBotUnavailable(bot) {
    if (!bot || typeof bot !== 'object') return true
    if (bot.archived === true || bot.disabled === true || bot.deleted === true || bot.unavailable === true) return true
    const status = typeof bot.status === 'string' ? bot.status.toLowerCase() : ''
    return status === 'archived' || status === 'deleted' || status === 'disabled' || status === 'unavailable'
  }

  function formatTargetSummary(role, profileMap, botMap) {
    const kind = role.targetKind === 'bot' ? 'bot' : 'agent'
    if (kind === 'bot') {
      const bot = botMap.get(role.botId)
      const label = bot?.name ? `@${bot.name}` : (role.botId || '未指定伙伴')
      return `伙伴 ${label} (${role.botId || '—'})`
    }
    const profile = profileMap.get(role.profileId)
    const label = profile?.name || role.profileId || '未指定 Agent'
    return role.model ? `${label} / ${role.model}` : label
  }

  function formatModelConfigSummary(cfg) {
    if (!cfg || typeof cfg !== 'object') return '默认'
    const entries = Object.entries(cfg).filter(([, v]) => v !== undefined && v !== null && v !== '')
    if (!entries.length) return '默认'
    return entries.map(([k, v]) => `${k}=${String(v)}`).join(', ')
  }

  function formatCeiling(value) {
    if (!value) return '默认'
    return Object.hasOwn(CEILING_LABELS, value) ? CEILING_LABELS[value] : String(value)
  }

  function validateRoleObject(role, { profileMap, profilesLoaded, botMap, botsLoaded, isBotUnavailable, ownerBotId = null }) {
    const targetKind = role.targetKind === 'bot' ? 'bot' : 'agent'
    if (targetKind === 'bot') {
      if (!role.botId || !VALID_ID.test(role.botId)) {
        return '伙伴委派职责必须指定有效的 botId。'
      }
      if (ownerBotId && role.botId === ownerBotId) {
        return '不能将职责委派给当前伙伴自身（ERR_SELF_DELEGATION）。'
      }
      if (botsLoaded) {
        const bot = botMap.get(role.botId)
        if (!bot || isBotUnavailable(bot)) {
          return `目标伙伴「${role.botId}」已删除或不可用（ERR_BOT_UNAVAILABLE）。`
        }
      }
      return null
    }
    if (!role.profileId || !VALID_ID.test(role.profileId)) {
      return '模型直跑职责必须指定有效的 profileId。'
    }
    if (profilesLoaded && !profileMap.has(role.profileId)) {
      return `Agent 配置「${role.profileId}」不可用（未在本机注册）。`
    }
    if (!role.model && (role.reasoningEffort !== undefined || role.fast !== undefined || role.modelConfig !== undefined)) {
      return '指定模型参数（reasoningEffort / fast / modelConfig）前必须先指定 model。'
    }
    return null
  }

  /**
   * Computes structured Before/After diff entries and inline validation diagnostics
   * against the authoritative server roles and available profiles/bots catalogs.
   */
  function computeDelegationRolesDiff(proposal, serverRoles = [], catalog = {}) {
    const profiles = Array.isArray(catalog.profiles) ? catalog.profiles : []
    const bots = Array.isArray(catalog.bots) ? catalog.bots : []
    const profilesLoaded = catalog.profilesLoaded !== false
    const botsLoaded = catalog.botsLoaded !== false
    const isBotUnavailable = typeof catalog.isBotRecordUnavailable === 'function'
      ? catalog.isBotRecordUnavailable
      : defaultIsBotUnavailable

    const profileMap = new Map(profiles.map(p => [p.id, p]))
    const botMap = new Map(bots.map(b => [b.id, b]))
    const isBotScope = proposal.scope === 'bot'
    const ownerBotId = isBotScope ? proposal.botId : null
    const targetBot = isBotScope ? (catalog.targetBot ?? botMap.get(proposal.botId) ?? null) : null
    let scopeError = null
    if (isBotScope && botsLoaded && (!targetBot || isBotUnavailable(targetBot))) {
      scopeError = `目标伙伴「${proposal.botId}」不存在或不可用（ERR_BOT_UNAVAILABLE）。`
    }

    const baselineRoles = isBotScope
      ? (Array.isArray(serverRoles) && (serverRoles.length > 0 || !Array.isArray(targetBot?.delegation?.roles))
        ? serverRoles
        : (targetBot?.delegation?.roles ?? []))
      : (Array.isArray(serverRoles) ? serverRoles : [])

    const existingById = new Map(baselineRoles.map(r => [r.id, r]))
    const roleIdCounts = new Map()
    for (const op of proposal.operations) {
      roleIdCounts.set(op.roleId, (roleIdCounts.get(op.roleId) || 0) + 1)
    }

    const botPolicyDiffs = []
    if (isBotScope) {
      const currentDelegation = targetBot?.delegation ?? null
      if (proposal.resetToGlobal) {
        const alreadyInherited = Boolean(targetBot && currentDelegation == null)
        botPolicyDiffs.push({
          field: 'delegation',
          label: '委派配置',
          old: alreadyInherited ? '继承全局' : '伙伴独立配置',
          next: '继承全局（delegation: null）',
          noOp: alreadyInherited,
        })
      } else {
        if (Object.hasOwn(proposal, 'enabled')) {
          const oldEnabled = currentDelegation?.enabled ?? null
          botPolicyDiffs.push({
            field: 'enabled',
            label: '委派模式',
            old: formatBotDelegationMode(oldEnabled),
            next: formatBotDelegationMode(proposal.enabled),
            noOp: oldEnabled === proposal.enabled,
          })
        }
        if (Object.hasOwn(proposal, 'triggerPrompt')) {
          const oldPrompt = typeof currentDelegation?.triggerPrompt === 'string' && currentDelegation.triggerPrompt.trim()
            ? currentDelegation.triggerPrompt.trim()
            : null
          const nextPrompt = proposal.triggerPrompt
          botPolicyDiffs.push({
            field: 'triggerPrompt',
            label: '触发规则提示词',
            old: oldPrompt || '继承全局默认',
            next: nextPrompt || '继承全局默认',
            noOp: oldPrompt === nextPrompt,
          })
        }
      }
    }

    const entries = proposal.operations.map(op => {
      const duplicateInProposal = (roleIdCounts.get(op.roleId) || 0) > 1
      const duplicateError = duplicateInProposal
        ? `提案中对同一职责「${op.roleId}」包含多条重复或互斥操作，请合并后重新生成。`
        : null

      if (op.op === 'create') {
        const role = op.role
        const duplicateInServer = existingById.has(op.roleId)
        let validationError = null
        if (duplicateError) {
          validationError = duplicateError
        } else if (duplicateInServer) {
          validationError = `职责标识「${op.roleId}」已存在，请更换标识或改为修改操作。`
        } else {
          validationError = validateRoleObject(role, { profileMap, profilesLoaded, botMap, botsLoaded, isBotUnavailable, ownerBotId })
        }
        return {
          key: op.key,
          index: op.index,
          op: 'create',
          roleId: op.roleId,
          before: null,
          after: role,
          displayName: role.name,
          targetKind: role.targetKind === 'bot' ? 'bot' : 'agent',
          diffs: [],
          descChanged: false,
          noOp: false,
          validationError,
        }
      }

      if (op.op === 'update') {
        const before = existingById.get(op.roleId) || null
        if (!before) {
          return {
            key: op.key,
            index: op.index,
            op: 'update',
            roleId: op.roleId,
            before: null,
            after: null,
            displayName: op.patch.name || op.roleId,
            targetKind: op.patch.targetKind === 'bot' ? 'bot' : 'agent',
            diffs: [],
            descChanged: false,
            noOp: false,
            validationError: duplicateError || `目标职责「${op.roleId}」不存在，可能已被删除。`,
          }
        }
        const after = applyPatchToRole(before, op.patch)
        const diffs = []
        const prevKind = before.targetKind === 'bot' ? 'bot' : 'agent'
        const nextKind = after.targetKind === 'bot' ? 'bot' : 'agent'
        if (before.name !== after.name) {
          diffs.push({ field: 'name', label: '名称', old: before.name, next: after.name })
        }
        if (prevKind !== nextKind) {
          diffs.push({
            field: 'target',
            label: '执行目标',
            old: formatTargetSummary(before, profileMap, botMap),
            next: formatTargetSummary(after, profileMap, botMap),
          })
          diffs.push({
            field: 'mode',
            label: '投递模式',
            old: prevKind === 'bot' ? (before.botSessionMode === 'main' ? '发到伙伴主会话 (main)' : '开新子会话 (child)') : '模型直跑',
            next: nextKind === 'bot' ? (after.botSessionMode === 'main' ? '发到伙伴主会话 (main)' : '开新子会话 (child)') : '模型直跑',
          })
        } else if (nextKind === 'bot') {
          if (before.botId !== after.botId) {
            const oldBot = botMap.get(before.botId)
            const newBot = botMap.get(after.botId)
            diffs.push({
              field: 'botId',
              label: '目标伙伴',
              old: oldBot?.name ? `@${oldBot.name} (${before.botId})` : String(before.botId || '—'),
              next: newBot?.name ? `@${newBot.name} (${after.botId})` : String(after.botId || '—'),
            })
          }
          const oldMode = before.botSessionMode === 'main' ? 'main' : 'child'
          const newMode = after.botSessionMode === 'main' ? 'main' : 'child'
          if (oldMode !== newMode) {
            diffs.push({
              field: 'botSessionMode',
              label: '投递模式',
              old: oldMode === 'main' ? '发到伙伴主会话 (main)' : '开新子会话 (child)',
              next: newMode === 'main' ? '发到伙伴主会话 (main)' : '开新子会话 (child)',
            })
          }
        } else {
          if (before.profileId !== after.profileId) {
            const oldP = profileMap.get(before.profileId)
            const newP = profileMap.get(after.profileId)
            diffs.push({
              field: 'profileId',
              label: 'Agent',
              old: oldP?.name ? `${oldP.name} (${before.profileId})` : String(before.profileId || '—'),
              next: newP?.name ? `${newP.name} (${after.profileId})` : String(after.profileId || '—'),
            })
          }
          if ((before.model || '') !== (after.model || '')) {
            diffs.push({ field: 'model', label: '模型', old: before.model || '默认', next: after.model || '默认' })
          }
          if ((before.reasoningEffort || '') !== (after.reasoningEffort || '')) {
            diffs.push({ field: 'reasoningEffort', label: '推理强度', old: before.reasoningEffort || '默认', next: after.reasoningEffort || '默认' })
          }
          if (Boolean(before.fast) !== Boolean(after.fast)) {
            diffs.push({ field: 'fast', label: 'Fast', old: before.fast ? '开启' : '关闭', next: after.fast ? '开启' : '关闭' })
          }
          if (stableJson(before.modelConfig ?? null) !== stableJson(after.modelConfig ?? null)) {
            diffs.push({
              field: 'modelConfig',
              label: '模型参数',
              old: formatModelConfigSummary(before.modelConfig),
              next: formatModelConfigSummary(after.modelConfig),
            })
          }
        }
        if ((before.enabled !== false) !== (after.enabled !== false)) {
          diffs.push({ field: 'enabled', label: '启用状态', old: before.enabled !== false ? '启用' : '停用', next: after.enabled !== false ? '启用' : '停用' })
        }
        if ((before.permissionCeiling || '') !== (after.permissionCeiling || '')) {
          diffs.push({ field: 'permissionCeiling', label: '权限上限', old: formatCeiling(before.permissionCeiling), next: formatCeiling(after.permissionCeiling) })
        }
        if (Boolean(before.readOnly) !== Boolean(after.readOnly)) {
          diffs.push({ field: 'readOnly', label: '只读模式', old: before.readOnly ? '开启' : '关闭', next: after.readOnly ? '开启' : '关闭' })
        }
        if ((before.maxDepth ?? null) !== (after.maxDepth ?? null)) {
          diffs.push({ field: 'maxDepth', label: 'maxDepth', old: before.maxDepth != null ? String(before.maxDepth) : '默认', next: after.maxDepth != null ? String(after.maxDepth) : '默认' })
        }
        if ((before.maxChildren ?? null) !== (after.maxChildren ?? null)) {
          diffs.push({ field: 'maxChildren', label: 'maxChildren', old: before.maxChildren != null ? String(before.maxChildren) : '默认', next: after.maxChildren != null ? String(after.maxChildren) : '默认' })
        }
        const descChanged = (before.description || '') !== (after.description || '')
        const validationError = duplicateError || validateRoleObject(after, { profileMap, profilesLoaded, botMap, botsLoaded, isBotUnavailable, ownerBotId })
        const noOp = diffs.length === 0
          && !descChanged
          && stableJson(cleanRoleForSubmit(before)) === stableJson(cleanRoleForSubmit(after))
        return {
          key: op.key,
          index: op.index,
          op: 'update',
          roleId: op.roleId,
          before,
          after,
          displayName: after.name || before.name || op.roleId,
          targetKind: nextKind,
          diffs,
          descChanged,
          noOp,
          validationError,
        }
      }

      // delete
      const before = existingById.get(op.roleId) || null
      return {
        key: op.key,
        index: op.index,
        op: 'delete',
        roleId: op.roleId,
        before,
        after: null,
        displayName: before?.name || op.roleId,
        targetKind: before?.targetKind === 'bot' ? 'bot' : 'agent',
        diffs: [],
        descChanged: false,
        noOp: false,
        validationError: duplicateError || (before ? null : `目标职责「${op.roleId}」不存在，可能已被删除。`),
      }
    })

    const counts = {
      create: entries.filter(e => e.op === 'create').length,
      update: entries.filter(e => e.op === 'update').length,
      delete: entries.filter(e => e.op === 'delete').length,
      invalid: entries.filter(e => Boolean(e.validationError)).length,
    }
    const isSingleCreate = !proposal.resetToGlobal && botPolicyDiffs.length === 0 && entries.length === 1 && entries[0].op === 'create'
    const hasPolicyChanges = botPolicyDiffs.some(d => !d.noOp)
    return { entries, counts, isSingleCreate, scopeError, targetBot, botPolicyDiffs, hasPolicyChanges }
  }

  /**
   * Merge only the selected operations into the authoritative server roles array,
   * returning a clean backend-compatible roles[] payload (no fallback, no unknown fields).
   */
  function mergeSelectedDelegationOperations(proposal, serverRoles = [], selectedKeys = null) {
    const selectedSet = selectedKeys instanceof Set
      ? selectedKeys
      : (Array.isArray(selectedKeys) ? new Set(selectedKeys) : new Set(proposal.operations.map(o => o.key)))
    const proposalRoleCounts = new Map()
    for (const op of proposal.operations) {
      proposalRoleCounts.set(op.roleId, (proposalRoleCounts.get(op.roleId) || 0) + 1)
    }
    const seenSelectedRoleIds = new Set()
    const next = (Array.isArray(serverRoles) ? serverRoles : []).map(role => cleanRoleForSubmit(role))
    let selectedCount = 0
    let applied = 0
    const appliedCounts = { create: 0, update: 0, delete: 0 }

    for (const op of proposal.operations) {
      if (!selectedSet.has(op.key)) continue
      selectedCount++
      if ((proposalRoleCounts.get(op.roleId) || 0) > 1 || seenSelectedRoleIds.has(op.roleId)) {
        throw new Error(`职责「${op.roleId}」存在重复或互斥操作，无法合并应用。`)
      }
      seenSelectedRoleIds.add(op.roleId)
      if (op.op === 'create') {
        if (next.some(r => r.id === op.roleId)) {
          throw new Error(`职责标识「${op.roleId}」已存在，无法重复创建。`)
        }
        next.push(cleanRoleForSubmit(op.role))
        applied++
        appliedCounts.create++
      } else if (op.op === 'update') {
        const idx = next.findIndex(r => r.id === op.roleId)
        if (idx < 0) throw new Error(`目标职责「${op.roleId}」不存在，无法修改。`)
        const updated = cleanRoleForSubmit(applyPatchToRole(next[idx], op.patch))
        if (stableJson(next[idx]) === stableJson(updated)) continue
        next[idx] = updated
        applied++
        appliedCounts.update++
      } else if (op.op === 'delete') {
        const idx = next.findIndex(r => r.id === op.roleId)
        if (idx < 0) throw new Error(`目标职责「${op.roleId}」不存在，无法删除。`)
        next.splice(idx, 1)
        applied++
        appliedCounts.delete++
      }
    }
    if (selectedCount === 0) throw new Error('请至少勾选 1 项变更后再应用。')
    if (applied === 0) throw new Error('与当前服务端配置一致（无字段变化）')
    if (next.length > MAX_ROLES) throw new Error(`生效后职责总数超过上限（最多 ${MAX_ROLES} 项）。`)
    return { roles: next, applied, appliedCounts }
  }

  /**
   * Build the updated `bot.delegation` payload (or `null` when resetting to inherit global)
   * for a `scope: "bot"` proposal against the authoritative bot record and global roles fallback.
   */
  function buildBotDelegationPayload(proposal, currentBot, globalRoles = [], selectedKeys = null) {
    if (!proposal || proposal.scope !== 'bot') {
      throw new Error('仅伙伴作用域提案（scope: "bot"）可构建伙伴委派配置。')
    }
    if (!currentBot || typeof currentBot !== 'object' || currentBot.id !== proposal.botId) {
      throw new Error(`目标伙伴「${proposal.botId}」不存在或不可用（ERR_BOT_UNAVAILABLE）。`)
    }
    const currentDelegation = currentBot.delegation ?? null
    if (proposal.resetToGlobal) {
      if (currentDelegation == null) {
        throw new Error('当前伙伴已继承全局委派配置（无变化）')
      }
      return {
        delegation: null,
        applied: 1,
        appliedCounts: { create: 0, update: 0, delete: 0, policy: 1, reset: 1 },
      }
    }

    const baseRoles = Array.isArray(currentDelegation?.roles)
      ? currentDelegation.roles
      : (Array.isArray(globalRoles) ? globalRoles : [])
    const curEnabled = currentDelegation?.enabled ?? null
    const nextEnabled = Object.hasOwn(proposal, 'enabled') ? proposal.enabled : curEnabled
    const curPrompt = typeof currentDelegation?.triggerPrompt === 'string' && currentDelegation.triggerPrompt.trim()
      ? currentDelegation.triggerPrompt.trim()
      : null
    const nextPrompt = Object.hasOwn(proposal, 'triggerPrompt') ? proposal.triggerPrompt : curPrompt

    const enabledChanged = Object.hasOwn(proposal, 'enabled') && curEnabled !== nextEnabled
    const promptChanged = Object.hasOwn(proposal, 'triggerPrompt') && curPrompt !== nextPrompt
    const policyApplied = (enabledChanged ? 1 : 0) + (promptChanged ? 1 : 0)

    let nextRoles = baseRoles.map(role => cleanRoleForSubmit(role))
    let roleApplied = 0
    let roleCounts = { create: 0, update: 0, delete: 0 }

    if (proposal.operations.length > 0) {
      const selectedSet = selectedKeys instanceof Set
        ? selectedKeys
        : (Array.isArray(selectedKeys) ? new Set(selectedKeys) : new Set(proposal.operations.map(o => o.key)))
      const hasSelectedOps = proposal.operations.some(op => selectedSet.has(op.key))
      if (hasSelectedOps) {
        try {
          const merged = mergeSelectedDelegationOperations(proposal, baseRoles, selectedSet)
          nextRoles = merged.roles
          roleApplied = merged.applied
          roleCounts = merged.appliedCounts
        } catch (err) {
          if (policyApplied > 0 && /无字段变化/.test(err?.message || '')) {
            nextRoles = baseRoles.map(role => cleanRoleForSubmit(role))
          } else {
            throw err
          }
        }
      } else if (policyApplied === 0) {
        throw new Error('请至少勾选 1 项变更后再应用。')
      }
    }

    for (const role of nextRoles) {
      if (role.targetKind === 'bot' && role.botId === proposal.botId) {
        throw new Error('不能将职责委派给当前伙伴自身（ERR_SELF_DELEGATION）。')
      }
    }

    const totalApplied = roleApplied + policyApplied
    if (totalApplied === 0) {
      throw new Error('与当前服务端配置一致（无字段变化）')
    }

    return {
      delegation: {
        enabled: nextEnabled,
        triggerPrompt: nextPrompt,
        roles: nextRoles,
      },
      applied: totalApplied,
      appliedCounts: { ...roleCounts, policy: policyApplied, reset: 0 },
    }
  }

  function matchServerErrorToEntry(errorOrPayload, entries, checkedKeys, extraPayload = null) {
    const checked = entries.filter(e => checkedKeys.has(e.key))
    if (checked.length === 0) return null

    const payload = isPlainObject(extraPayload)
      ? extraPayload
      : (isPlainObject(errorOrPayload) ? errorOrPayload : null)
    const rawRoleId = payload?.role_id ?? payload?.roleId ?? payload?.details?.role_id ?? payload?.details?.roleId
    const structuredRoleId = typeof rawRoleId === 'string' && rawRoleId.trim() ? rawRoleId.trim() : ''
    if (structuredRoleId) {
      const byStructured = checked.filter(e => e.roleId === structuredRoleId)
      return byStructured.length === 1 ? byStructured[0].key : null
    }

    const text = typeof errorOrPayload === 'string'
      ? errorOrPayload
      : String(payload?.error ?? payload?.message ?? '')
    if (!text) return null

    const byRoleId = checked.filter(e => e.roleId && text.includes(e.roleId))
    if (byRoleId.length === 1) return byRoleId[0].key
    if (byRoleId.length > 1) return null

    const byBotId = checked.filter(e => {
      const target = e.after || e.before
      return Boolean(target?.botId && text.includes(target.botId))
    })
    if (byBotId.length === 1) return byBotId[0].key
    if (byBotId.length > 1) return null

    const byModel = checked.filter(e => {
      const target = e.after || e.before
      return Boolean(target?.model && text.includes(target.model))
    })
    if (byModel.length === 1) return byModel[0].key
    if (byModel.length > 1) return null

    const byProfileId = checked.filter(e => {
      const target = e.after || e.before
      return Boolean(target?.profileId && text.includes(target.profileId))
    })
    if (byProfileId.length === 1) return byProfileId[0].key
    if (byProfileId.length > 1) return null

    if (checked.length === 1) return checked[0].key
    return null
  }

  function buildDelegationRolesCardComponent(deps) {
    const {
      React, h, kodeT, Button, Failure, IconLoadingOutlineRegular,
      fetchHost, parseHostJson, directory,
    } = deps
    const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React

    const proposalRuns = new Map()
    const noopSubscribe = () => () => {}
    const emptyDirSnapshot = { data: null, busy: false, error: '' }

    function DelegationRolesProposalCard({ code, streaming }) {
      const dirStore = useMemo(
        () => (typeof directory === 'function' ? directory(undefined, 'local', true) : null),
        [],
      )
      const subscribeDir = useCallback(
        listener => (dirStore && typeof dirStore.subscribe === 'function' ? dirStore.subscribe(listener) : noopSubscribe()),
        [dirStore],
      )
      const getDirSnapshot = useCallback(
        () => (dirStore && typeof dirStore.getSnapshot === 'function' ? dirStore.getSnapshot() : emptyDirSnapshot),
        [dirStore],
      )
      const dirSnap = useSyncExternalStore(subscribeDir, getDirSnapshot)
      const botsData = typeof deps.useBotsData === 'function' ? deps.useBotsData() : null
      const avatarRules = typeof deps.useAvatarRules === 'function' ? deps.useAvatarRules('local') : null
      const avatarLibrary = typeof deps.useAvatarLibrary === 'function'
        ? deps.useAvatarLibrary(Boolean(avatarRules?.rules?.length))
        : null

      const parsed = useMemo(() => {
        if (streaming) return { proposal: null, error: null }
        try {
          return { proposal: parseDelegationRolesProposal(code), error: null }
        } catch (err) {
          return { proposal: null, error: err?.message || String(err) }
        }
      }, [code, streaming])

      const [serverState, setServerState] = useState({
        loading: true,
        revision: null,
        botsRevision: null,
        roles: [],
        globalRoles: [],
        profiles: null,
        bots: null,
        botsReady: false,
        error: '',
      })
      const [runState, setRunState] = useState(() => proposalRuns.get(code)?.state ?? { phase: 'pending' })
      const [checkedKeys, setCheckedKeys] = useState(() => new Set(parsed.proposal ? parsed.proposal.operations.map(o => o.key) : []))
      const [expandedDesc, setExpandedDesc] = useState(() => new Set())
      const [serverRowErrors, setServerRowErrors] = useState(() => ({}))
      const [reloadingConflict, setReloadingConflict] = useState(false)

      const trackerRef = useRef({ code, mounted: true, proposal: parsed.proposal })
      const abortRef = useRef(null)
      const applyGuardRef = useRef(false)
      trackerRef.current.proposal = parsed.proposal

      const isCurrent = (targetCode = trackerRef.current.code) => (
        Boolean(trackerRef.current.mounted) && trackerRef.current.code === targetCode
      )
      const ensureSignal = () => {
        if (!trackerRef.current.mounted) return null
        if (!abortRef.current || abortRef.current.signal.aborted) {
          abortRef.current = new AbortController()
        }
        return abortRef.current.signal
      }
      const dropTransientApplyingRun = targetCode => {
        if (proposalRuns.get(targetCode)?.state?.phase === 'applying') {
          proposalRuns.delete(targetCode)
        }
      }

      // Reset component state cleanly whenever `code` prop switches on the same mounted card
      useEffect(() => {
        const prevCode = trackerRef.current.code
        if (prevCode !== code) {
          abortRef.current?.abort()
          abortRef.current = null
          applyGuardRef.current = false
          dropTransientApplyingRun(prevCode)
        }
        trackerRef.current.code = code
        const cached = proposalRuns.get(code)
        setRunState(cached?.state ?? { phase: 'pending' })
        setCheckedKeys(new Set(parsed.proposal ? parsed.proposal.operations.map(o => o.key) : []))
        setExpandedDesc(new Set())
        setServerRowErrors({})
        setReloadingConflict(false)
        if (!cached) return undefined
        const listener = next => {
          if (trackerRef.current.mounted && trackerRef.current.code === code) setRunState(next)
        }
        cached.listeners.add(listener)
        return () => { cached.listeners.delete(listener) }
      }, [code, parsed.proposal])

      const loadServerState = useCallback(async ({ signal, targetCode, targetProposal } = {}) => {
        const activeCode = targetCode ?? trackerRef.current.code
        const activeProposal = targetProposal ?? trackerRef.current.proposal
        const activeSignal = signal ?? ensureSignal()
        if (!trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
        if (typeof fetchHost !== 'function') {
          setServerState(prev => ({ ...prev, loading: false }))
          return null
        }
        setServerState(prev => ({ ...prev, loading: true, error: '' }))
        try {
          if (activeProposal?.scope === 'bot') {
            const reqInit = {
              method: 'GET', credentials: 'same-origin', cache: 'no-store',
              ...(activeSignal ? { signal: activeSignal } : {}),
            }
            const [botsRes, rolesRes] = await Promise.all([
              fetchHost('/api/kode/bots', reqInit, 'local'),
              fetchHost('/api/kode/delegation-roles', reqInit, 'local').catch(() => null),
            ])
            if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
            const botsBody = await parseHostJson(botsRes)
            if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
            if (!botsRes.ok) throw new Error(botsBody?.error || kodeT('读取伙伴列表失败，请重试。'))
            if (!Array.isArray(botsBody?.bots)) {
              throw new Error(kodeT('伙伴列表响应格式无效，请重试。'))
            }
            let globalRevision = null
            let globalRoles = []
            let serverProfiles = null
            if (rolesRes) {
              const rolesBody = await parseHostJson(rolesRes).catch(() => null)
              if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
              if (rolesRes.ok && Array.isArray(rolesBody?.roles)) {
                globalRoles = rolesBody.roles
                if (Number.isSafeInteger(rolesBody?.revision)) globalRevision = rolesBody.revision
                if (Array.isArray(rolesBody?.profiles)) serverProfiles = rolesBody.profiles
              }
            }
            const rawBotsRev = botsBody?.revision ?? botsBody?.version
            const botsRevision = Number.isSafeInteger(rawBotsRev) && rawBotsRev >= 0 ? rawBotsRev : null
            const matchedBot = botsBody.bots.find(b => b?.id === activeProposal.botId) || null
            const effectiveRoles = Array.isArray(matchedBot?.delegation?.roles)
              ? matchedBot.delegation.roles
              : globalRoles
            const next = {
              loading: false,
              revision: globalRevision,
              botsRevision,
              roles: effectiveRoles,
              globalRoles,
              profiles: serverProfiles,
              bots: botsBody.bots,
              botsReady: true,
              error: '',
            }
            setServerState(next)
            return next
          }

          const res = await fetchHost('/api/kode/delegation-roles', {
            method: 'GET', credentials: 'same-origin', cache: 'no-store',
            ...(activeSignal ? { signal: activeSignal } : {}),
          }, 'local')
          if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
          const data = await parseHostJson(res)
          if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
          if (!res.ok) throw new Error(data?.error || '读取委派职责失败，请重试。')
          if (!Number.isSafeInteger(data?.revision) || !Array.isArray(data?.roles)) {
            throw new Error('职责配置响应格式无效，请重试。')
          }
          const next = {
            loading: false,
            revision: data.revision,
            botsRevision: null,
            roles: data.roles,
            globalRoles: data.roles,
            profiles: Array.isArray(data.profiles) ? data.profiles : null,
            bots: Array.isArray(data.bots) ? data.bots : null,
            botsReady: Array.isArray(data.bots),
            error: '',
          }
          setServerState(next)
          return next
        } catch (err) {
          if (activeSignal?.aborted || !trackerRef.current.mounted || trackerRef.current.code !== activeCode) return null
          setServerState(prev => ({ ...prev, loading: false, error: err?.message || String(err) }))
          return null
        }
      }, [])

      useEffect(() => {
        trackerRef.current.mounted = true
        const effectCode = code
        const effectProposal = parsed.proposal
        if (streaming || !effectProposal) {
          return () => {
            trackerRef.current.mounted = false
            applyGuardRef.current = false
            abortRef.current?.abort()
            abortRef.current = null
            dropTransientApplyingRun(effectCode)
          }
        }
        const controller = new AbortController()
        abortRef.current?.abort()
        abortRef.current = controller
        if (dirStore && typeof dirStore.load === 'function') void dirStore.load()
        if (typeof deps.refreshBots === 'function') void deps.refreshBots({ minIntervalMs: 30000 })
        void loadServerState({ signal: controller.signal, targetCode: effectCode, targetProposal: effectProposal })
        return () => {
          trackerRef.current.mounted = false
          applyGuardRef.current = false
          controller.abort()
          if (abortRef.current && abortRef.current !== controller) {
            abortRef.current.abort()
          }
          abortRef.current = null
          dropTransientApplyingRun(effectCode)
        }
      }, [streaming, parsed.proposal, dirStore, loadServerState, code])

      const profiles = useMemo(
        () => (Array.isArray(dirSnap?.data?.profiles) && dirSnap.data.profiles.length > 0
          ? dirSnap.data.profiles
          : (serverState.profiles ?? dirSnap?.data?.profiles ?? [])),
        [dirSnap?.data?.profiles, serverState.profiles],
      )
      const profilesLoaded = Boolean(dirSnap?.data || serverState.profiles !== null)
      const bots = useMemo(
        () => (parsed.proposal?.scope === 'bot' && Array.isArray(serverState.bots)
          ? serverState.bots
          : (Array.isArray(botsData?.bots) && botsData.bots.length > 0
            ? botsData.bots
            : (serverState.bots ?? botsData?.bots ?? []))),
        [parsed.proposal?.scope, botsData?.bots, serverState.bots],
      )
      const botsLoaded = Boolean(serverState.bots !== null || botsData)

      const diffModel = useMemo(() => {
        if (!parsed.proposal) return null
        return computeDelegationRolesDiff(parsed.proposal, serverState.roles, {
          profiles,
          profilesLoaded,
          bots,
          botsLoaded,
          isBotRecordUnavailable: deps.isBotRecordUnavailable,
        })
      }, [parsed.proposal, serverState.roles, profiles, profilesLoaded, bots, botsLoaded])

      const publishRun = useCallback((next, targetCode = code) => {
        if (!trackerRef.current.mounted || trackerRef.current.code !== targetCode) return
        let entry = proposalRuns.get(targetCode)
        if (!entry) {
          entry = { state: next, listeners: new Set() }
          proposalRuns.set(targetCode, entry)
        } else {
          entry.state = next
        }
        setRunState(next)
        for (const fn of entry.listeners) fn(next)
      }, [code])

      const isInitialLoading = parsed.proposal
        && serverState.loading
        && (parsed.proposal.scope === 'bot' ? !serverState.botsReady : serverState.revision === null)
        && runState.phase === 'pending'

      // 1) Streaming or initial server loading state
      if (streaming || isInitialLoading) {
        const loadingTitle = streaming ? '正在解析委派职责提案…' : '正在核对当前委派职责…'
        const loadingNote = streaming
          ? '正在等待完整提案并比对当前配置…'
          : (parsed.proposal?.scope === 'bot' ? kodeT('正在拉取最新伙伴配置与职责…') : '正在拉取最新职责列表与版本…')
        return h('div', {
          className: 'kode-dr-card is-loading',
          'data-phase': streaming ? 'streaming' : 'loading',
          role: 'status',
          'aria-live': 'polite',
        },
        h('div', { className: 'kode-dr-topband', 'aria-hidden': true }),
        h('div', { className: 'kode-dr-progress', 'aria-hidden': true }, h('div', { className: 'kode-dr-progress-fill' })),
        h('div', { className: 'kode-dr-head' },
          h('div', { className: 'kode-dr-head-id' },
            h('span', { className: 'kode-dr-icon is-loading', 'aria-hidden': true },
              IconLoadingOutlineRegular ? h(IconLoadingOutlineRegular, { size: 17 }) : '⋯'),
            h('div', { className: 'kode-dr-titles' },
              h('div', { className: 'kode-dr-name-row' },
                h('h3', { className: 'kode-dr-name' }, loadingTitle),
                h('span', { className: 'kode-dr-badge is-accent' },
                  h('span', { className: 'kode-dr-dot is-blue is-pulse', 'aria-hidden': true }),
                  streaming ? '流式解析中' : '同步配置中')),
              h('div', { className: 'kode-dr-skel', style: { width: '64%' }, 'aria-hidden': true })))),
        h('div', { className: 'kode-dr-body', 'aria-hidden': true },
          h('div', { className: 'kode-dr-skel is-row' }),
          h('div', { className: 'kode-dr-skel is-row' })),
        h('div', { className: 'kode-dr-footer' },
          h('span', { className: 'kode-dr-footer-note' }, loadingNote),
          h('div', { className: 'kode-dr-footer-actions' },
            h(Button, { variant: 'primary', size: 'sm', disabled: true }, streaming ? '解析中…' : '核对中…'))))
      }

      // 2) Protocol parse error state
      if (parsed.error || !parsed.proposal || !diffModel) {
        return h('div', { className: 'kode-dr-card is-error', 'data-phase': 'error', role: 'alert' },
          h('div', { className: 'kode-dr-topband is-err', 'aria-hidden': true }),
          h('div', { className: 'kode-dr-head' },
            h('div', { className: 'kode-dr-head-id' },
              h('span', { className: 'kode-dr-icon is-err', 'aria-hidden': true }, '!'),
              h('div', { className: 'kode-dr-titles' },
                h('div', { className: 'kode-dr-name-row' },
                  h('h3', { className: 'kode-dr-name' }, '委派职责提案校验未通过'),
                  h('span', { className: 'kode-dr-badge is-err' }, '格式需修正'))))),
          h('div', { className: 'kode-dr-body' },
            h('div', { className: 'kode-dr-notice is-err' },
              Failure ? h(Failure, { text: parsed.error || '提案内容不完整。' }) : h('span', null, parsed.error || '提案内容不完整。'))),
          h('div', { className: 'kode-dr-footer' },
            h('span', { className: 'kode-dr-footer-note is-err' }, '请让对话修正后重新输出委派职责提案卡。')))
      }

      const proposal = parsed.proposal
      const isBotScope = proposal.scope === 'bot'
      const { entries, counts, isSingleCreate, scopeError: rawScopeError, targetBot, botPolicyDiffs: rawPolicyDiffs, hasPolicyChanges: rawHasPolicyChanges } = diffModel
      const phase = runState.phase || 'pending'
      const isApplying = phase === 'applying'
      const isApplied = phase === 'applied'
      const isConflict = phase === 'conflict'
      const isDismissed = phase === 'dismissed'
      const isEditable = !isApplying && !isApplied && !isConflict && !isDismissed

      const targetBotName = targetBot?.name || runState.botName || (isBotScope ? proposal.botId : '')
      const scopeError = isApplied ? null : rawScopeError
      const displayPolicyDiffs = isApplied && Array.isArray(runState.appliedPolicyDiffs)
        ? runState.appliedPolicyDiffs
        : (rawPolicyDiffs || [])
      const hasPolicyChanges = !isApplied && Boolean(rawHasPolicyChanges)
      const serverReady = isBotScope ? serverState.botsReady : serverState.revision !== null

      const openDelegationSettings = () => {
        if (isBotScope && typeof deps.openBotSettings === 'function') {
          void deps.openBotSettings(proposal.botId, 'delegation')
          return
        }
        if (typeof deps.openSettings === 'function' && deps.slots) {
          deps.openSettings(deps.slots, 'kode-collab')
        }
      }

      const displayEntries = isApplied && Array.isArray(runState.appliedEntries)
        ? runState.appliedEntries
        : entries
      const effectiveEntryError = entry => (isApplied ? null : (entry.validationError || serverRowErrors[entry.key] || null))
      const checkedEntries = isSingleCreate ? entries : entries.filter(e => checkedKeys.has(e.key))
      const checkedInvalidEntries = checkedEntries.filter(e => Boolean(effectiveEntryError(e)))
      const checkedActionableEntries = checkedEntries.filter(e => !effectiveEntryError(e) && !e.noOp)
      const validUncheckedOrChecked = entries.filter(e => !effectiveEntryError(e) && !e.noOp)
      const hasAnyCheckedError = checkedInvalidEntries.length > 0
      const allCheckedNoOp = isBotScope
        ? (!scopeError && !hasAnyCheckedError && !hasPolicyChanges && checkedActionableEntries.length === 0 && (proposal.resetToGlobal || displayPolicyDiffs.length > 0 || checkedEntries.length > 0))
        : (checkedEntries.length > 0 && !hasAnyCheckedError && checkedActionableEntries.length === 0)
      const hasSelection = isBotScope
        ? (proposal.resetToGlobal || hasPolicyChanges || checkedEntries.length > 0)
        : (checkedEntries.length > 0)
      const hasSubmitError = Boolean(runState.submitError)
      const hasLoadError = Boolean(serverState.error)
      const showErrorVisual = !isApplied && !isConflict && !isDismissed && (Boolean(scopeError) || hasAnyCheckedError || hasSubmitError || hasLoadError)

      const revisionChangedFromProposal = !isBotScope
        && proposal.baseRevision !== null
        && serverState.revision !== null
        && proposal.baseRevision !== serverState.revision

      // 3) Dismissed compact non-destructive state
      if (isDismissed) {
        const defaultDismissTitle = isBotScope
          ? (proposal.resetToGlobal ? kodeT('重置伙伴委派为继承全局') : (isSingleCreate ? entries[0].displayName : kodeT('更新伙伴委派配置')))
          : (isSingleCreate ? entries[0].displayName : '批量更新委派职责列表')
        const summaryTitle = proposal.title || defaultDismissTitle
        return h('div', { className: 'kode-dr-card is-dismissed', 'data-phase': 'dismissed', 'data-scope': proposal.scope, ...(isBotScope ? { 'data-bot-id': proposal.botId } : {}) },
          h('div', { className: 'kode-dr-topband is-muted', 'aria-hidden': true }),
          h('div', { className: 'kode-dr-head is-plain' },
            h('div', { className: 'kode-dr-head-id' },
              h('span', { className: 'kode-dr-icon is-muted', 'aria-hidden': true }, '×'),
              h('div', { className: 'kode-dr-titles' },
                h('div', { className: 'kode-dr-name-row' },
                  h('h3', { className: 'kode-dr-name is-muted' }, summaryTitle),
                  h('span', { className: 'kode-dr-badge' }, '已暂不应用')),
                h('p', { className: 'kode-dr-sub' }, '未写入任何变更 · 如需微调可直接告诉对话重新生成'))),
            h('div', { className: 'kode-dr-head-right' },
              h(Button, {
                variant: 'outline',
                size: 'sm',
                onClick: () => publishRun({ phase: 'pending' }),
              }, '重新展开'))))
      }

      const executeApply = async keysToApply => {
        const runCode = code
        if (!isCurrent(runCode) || applyGuardRef.current || isApplying || isApplied) return

        if (isBotScope) {
          if (!serverState.botsReady) {
            publishRun({ phase: 'pending', submitError: kodeT('尚未读取到最新伙伴配置，请先重新加载。') }, runCode)
            return
          }
          if (scopeError || !targetBot) {
            publishRun({ phase: 'pending', submitError: scopeError || `目标伙伴「${proposal.botId}」不存在或不可用（ERR_BOT_UNAVAILABLE）。` }, runCode)
            return
          }
          const applySet = keysToApply instanceof Set ? keysToApply : new Set(checkedEntries.map(e => e.key))
          const targetEntries = entries.filter(e => applySet.has(e.key))
          const blocking = targetEntries.filter(e => Boolean(e.validationError))
          if (blocking.length > 0) {
            publishRun({ phase: 'pending', submitError: '所选变更中存在校验未通过项，请取消勾选异常项后再应用。' }, runCode)
            return
          }
          const actionableTargetEntries = targetEntries.filter(e => !e.noOp)
          let built
          try {
            built = buildBotDelegationPayload(proposal, targetBot, serverState.globalRoles, applySet)
          } catch (err) {
            publishRun({ phase: 'pending', submitError: err?.message || String(err) }, runCode)
            return
          }

          const signal = ensureSignal()
          if (!signal || signal.aborted || !isCurrent(runCode)) return
          applyGuardRef.current = true
          setServerRowErrors({})
          publishRun({ phase: 'applying', applyingCount: built.applied }, runCode)

          try {
            const nextBot = {
              ...pickStoredBotFields(targetBot),
              id: targetBot.id,
              delegation: built.delegation,
            }
            const beforeBotsRevision = Number.isSafeInteger(serverState.botsRevision) ? serverState.botsRevision : null
            const res = await fetchHost('/api/kode/bots', {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              signal,
              body: JSON.stringify({
                action: 'upsert',
                bot: nextBot,
                ...(beforeBotsRevision !== null ? { expected_version: beforeBotsRevision } : {}),
              }),
            }, 'local')
            if (signal.aborted || !isCurrent(runCode)) {
              dropTransientApplyingRun(runCode)
              return
            }
            const result = await parseHostJson(res)
            if (signal.aborted || !isCurrent(runCode)) {
              dropTransientApplyingRun(runCode)
              return
            }
            if (res.status === 409) {
              const serverRev = Number.isSafeInteger(result?.revision)
                ? result.revision
                : (Number.isSafeInteger(result?.version) ? result.version : null)
              publishRun({
                phase: 'conflict',
                scope: 'bot',
                beforeRevision: beforeBotsRevision,
                serverRevision: serverRev,
                conflictMessage: result?.error || kodeT('伙伴配置已在别处更新，未覆盖最新保存。'),
              }, runCode)
              return
            }
            if (!res.ok) {
              const msg = result?.error || kodeT('保存伙伴委派配置失败，请重试。')
              const matchedKey = matchServerErrorToEntry(msg, entries, applySet, result)
              if (matchedKey && isCurrent(runCode)) {
                setServerRowErrors({ [matchedKey]: msg })
              }
              publishRun({ phase: 'pending', submitError: msg }, runCode)
              return
            }

            const savedBots = Array.isArray(result?.bots)
              ? result.bots
              : (Array.isArray(serverState.bots)
                ? serverState.bots.map(row => (row?.id === targetBot.id ? { ...row, delegation: built.delegation } : row))
                : [{ ...targetBot, delegation: built.delegation }])
            const savedBot = savedBots.find(row => row?.id === targetBot.id) || { ...targetBot, delegation: built.delegation }
            const savedRoles = built.delegation === null
              ? serverState.globalRoles
              : (Array.isArray(savedBot?.delegation?.roles) ? savedBot.delegation.roles : built.delegation.roles)
            const rawAfterRev = result?.revision ?? result?.version
            const afterBotsRevision = Number.isSafeInteger(rawAfterRev) && rawAfterRev >= 0
              ? rawAfterRev
              : (beforeBotsRevision !== null ? beforeBotsRevision + 1 : null)

            if (isCurrent(runCode)) {
              setServerState(prev => ({
                ...prev,
                loading: false,
                botsRevision: afterBotsRevision,
                roles: savedRoles,
                bots: savedBots,
                botsReady: true,
                error: '',
              }))
            }

            // Refresh / invalidate client bots & catalog caches
            try {
              if (typeof deps.publishBots === 'function' && Array.isArray(result?.bots)) {
                deps.publishBots({ data: result, error: '' })
              }
              if (typeof deps.refreshBots === 'function') {
                void deps.refreshBots({ minIntervalMs: 0 })
              }
              if (dirStore && typeof dirStore.load === 'function') {
                void dirStore.load()
              }
              if (typeof window !== 'undefined' && typeof deps.kodeEmbedded === 'function' && deps.kodeEmbedded()) {
                window.kodeHost?.request?.('bots-changed')
              }
            } catch { /* non-blocking cache refresh */ }

            // Best-effort Host route audit refresh (audits both global and per-bot routes)
            let auditIssues = null
            try {
              const auditRes = await fetchHost('/api/kode/delegation-roles/audit', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
              }, 'local')
              if (!signal.aborted && isCurrent(runCode) && auditRes?.ok) {
                const auditBody = await parseHostJson(auditRes)
                if (!signal.aborted && isCurrent(runCode) && Array.isArray(auditBody?.issues)) {
                  auditIssues = auditBody.issues.length
                }
              }
            } catch { /* non-blocking */ }

            if (signal.aborted || !isCurrent(runCode)) {
              dropTransientApplyingRun(runCode)
              return
            }

            publishRun({
              phase: 'applied',
              scope: 'bot',
              botId: targetBot.id,
              botName: savedBot.name || targetBot.name || targetBot.id,
              resetToGlobal: proposal.resetToGlobal,
              appliedCount: built.applied,
              appliedCounts: built.appliedCounts,
              appliedEntries: actionableTargetEntries.map(e => ({ ...e, validationError: null, noOp: false })),
              appliedPolicyDiffs: (rawPolicyDiffs || []).filter(d => !d.noOp),
              enabledTotal: Array.isArray(savedRoles) ? savedRoles.filter(r => r.enabled !== false).length : 0,
              auditIssues,
            }, runCode)
          } catch (err) {
            if (signal.aborted || !isCurrent(runCode)) {
              dropTransientApplyingRun(runCode)
              return
            }
            const msg = err?.message || String(err)
            publishRun({ phase: 'pending', submitError: msg }, runCode)
          } finally {
            if (trackerRef.current.code === runCode) {
              applyGuardRef.current = false
            }
          }
          return
        }

        if (serverState.revision === null) {
          publishRun({ phase: 'pending', submitError: '尚未读取到最新配置版本，请先重新加载。' }, runCode)
          return
        }
        const applySet = keysToApply instanceof Set ? keysToApply : new Set(checkedEntries.map(e => e.key))
        const targetEntries = entries.filter(e => applySet.has(e.key))
        const blocking = targetEntries.filter(e => Boolean(e.validationError))
        if (blocking.length > 0) {
          publishRun({ phase: 'pending', submitError: '所选变更中存在校验未通过项，请取消勾选异常项后再应用。' }, runCode)
          return
        }
        const actionableTargetEntries = targetEntries.filter(e => !e.noOp)
        if (actionableTargetEntries.length === 0) {
          publishRun({ phase: 'pending', submitError: '与当前服务端配置一致（无字段变化）' }, runCode)
          return
        }
        let merged
        try {
          merged = mergeSelectedDelegationOperations(proposal, serverState.roles, applySet)
        } catch (err) {
          publishRun({ phase: 'pending', submitError: err?.message || String(err) }, runCode)
          return
        }

        const signal = ensureSignal()
        if (!signal || signal.aborted || !isCurrent(runCode)) return
        const beforeRevision = serverState.revision
        applyGuardRef.current = true
        setServerRowErrors({})
        publishRun({ phase: 'applying', applyingCount: merged.applied }, runCode)

        try {
          const res = await fetchHost('/api/kode/delegation-roles', {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            signal,
            body: JSON.stringify({
              expectedRevision: beforeRevision,
              roles: merged.roles,
            }),
          }, 'local')
          if (signal.aborted || !isCurrent(runCode)) {
            dropTransientApplyingRun(runCode)
            return
          }
          const result = await parseHostJson(res)
          if (signal.aborted || !isCurrent(runCode)) {
            dropTransientApplyingRun(runCode)
            return
          }
          if (res.status === 409) {
            publishRun({
              phase: 'conflict',
              beforeRevision,
              serverRevision: Number.isSafeInteger(result?.revision) ? result.revision : null,
              conflictMessage: result?.error || '职责配置已在别处更新，未覆盖最新保存。',
            }, runCode)
            return
          }
          if (!res.ok) {
            const msg = result?.error || '保存委派职责失败，请重试。'
            const matchedKey = matchServerErrorToEntry(msg, entries, applySet, result)
            if (matchedKey && isCurrent(runCode)) {
              setServerRowErrors({ [matchedKey]: msg })
            }
            publishRun({ phase: 'pending', submitError: msg }, runCode)
            return
          }

          const afterRevision = Number.isSafeInteger(result?.revision) ? result.revision : beforeRevision + 1
          const savedRoles = Array.isArray(result?.roles) ? result.roles : merged.roles
          if (isCurrent(runCode)) {
            setServerState(prev => ({ ...prev, loading: false, revision: afterRevision, roles: savedRoles, error: '' }))
          }

          // Best-effort Host route audit refresh (same behavior as DelegationSettingsBody)
          let auditIssues = null
          try {
            const auditRes = await fetchHost('/api/kode/delegation-roles/audit', {
              method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
            }, 'local')
            if (!signal.aborted && isCurrent(runCode) && auditRes?.ok) {
              const auditBody = await parseHostJson(auditRes)
              if (!signal.aborted && isCurrent(runCode) && Array.isArray(auditBody?.issues)) {
                auditIssues = auditBody.issues.length
              }
            }
          } catch { /* non-blocking */ }

          if (signal.aborted || !isCurrent(runCode)) {
            dropTransientApplyingRun(runCode)
            return
          }

          publishRun({
            phase: 'applied',
            beforeRevision,
            afterRevision,
            appliedCount: merged.applied,
            appliedCounts: merged.appliedCounts,
            appliedEntries: actionableTargetEntries.map(e => ({ ...e, validationError: null, noOp: false })),
            enabledTotal: savedRoles.filter(r => r.enabled !== false).length,
            auditIssues,
          }, runCode)
        } catch (err) {
          if (signal.aborted || !isCurrent(runCode)) {
            dropTransientApplyingRun(runCode)
            return
          }
          const msg = err?.message || String(err)
          publishRun({ phase: 'pending', submitError: msg }, runCode)
        } finally {
          if (trackerRef.current.code === runCode) {
            applyGuardRef.current = false
          }
        }
      }

      const recomputeFromLatest = async () => {
        const runCode = code
        if (!isCurrent(runCode) || reloadingConflict) return
        const signal = ensureSignal()
        if (!signal) return
        setReloadingConflict(true)
        setServerRowErrors({})
        const latest = await loadServerState({ signal, targetCode: runCode, targetProposal: proposal })
        if (signal.aborted || !isCurrent(runCode)) return
        setReloadingConflict(false)
        if (latest) {
          publishRun({
            phase: 'pending',
            recomputedRevision: isBotScope ? latest.botsRevision : latest.revision,
            ...(isBotScope ? { recomputedBot: true } : {}),
          }, runCode)
        }
      }

      const toggleCheck = key => {
        setCheckedKeys(prev => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
        if (serverRowErrors[key]) {
          setServerRowErrors(prev => {
            const next = { ...prev }
            delete next[key]
            return next
          })
        }
        if (runState.submitError) publishRun({ phase: 'pending' })
      }

      const toggleAll = () => {
        if (checkedKeys.size === entries.length) setCheckedKeys(new Set())
        else setCheckedKeys(new Set(entries.map(e => e.key)))
        if (runState.submitError) publishRun({ phase: 'pending' })
      }

      const applyValidSubset = () => {
        const validKeys = new Set(validUncheckedOrChecked.map(e => e.key))
        setCheckedKeys(validKeys)
        void executeApply(validKeys)
      }

      const toggleDesc = key => {
        setExpandedDesc(prev => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const profileMap = new Map(profiles.map(p => [p.id, p]))
      const botMap = new Map(bots.map(b => [b.id, b]))

      const cardTone = isApplied ? ' is-done' : isConflict ? ' is-warn' : showErrorVisual ? ' is-error' : ''
      const topBandTone = isApplied ? ' is-done' : isConflict ? ' is-warn' : showErrorVisual ? ' is-err' : (isBotScope || (isSingleCreate && entries[0].targetKind === 'bot') ? ' is-bot-brand' : '')
      const iconTone = isApplied ? ' is-ok' : isConflict ? ' is-warn' : showErrorVisual ? ' is-err' : (isBotScope || (isSingleCreate && entries[0].targetKind === 'bot') ? ' is-bot' : '')
      const iconGlyph = isApplied ? '✓' : isConflict ? '⚠' : showErrorVisual ? '!' : (isBotScope && proposal.resetToGlobal ? '↺' : (isSingleCreate ? (entries[0].targetKind === 'bot' ? '✦' : '＋') : (isBotScope ? '✦' : '⇄')))

      const scopeBadge = isBotScope
        ? h('span', { className: 'kode-dr-badge is-bot' },
          targetBot?.name
            ? kodeT('伙伴：@{name}', { name: targetBot.name })
            : kodeT('伙伴：{id}', { id: proposal.botId }))
        : h('span', { className: 'kode-dr-badge' }, kodeT('全局作用域'))

      const phaseBadge = isApplying
        ? h('span', { className: 'kode-dr-badge is-accent', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'kode-dr-dot is-blue is-pulse', 'aria-hidden': true }), '应用中')
        : isApplied
          ? h('span', { className: 'kode-dr-badge is-ok' }, '✓ 已应用')
          : isConflict
            ? h('span', { className: 'kode-dr-badge is-warn' }, '版本冲突 · 需重算')
            : showErrorVisual
              ? h('span', { className: 'kode-dr-badge is-err' },
                !scopeError && checkedInvalidEntries.length > 0
                  ? kodeT('{n} 项校验未通过', { n: checkedInvalidEntries.length })
                  : '校验未通过')
              : h('span', { className: `kode-dr-badge ${isBotScope || (isSingleCreate && entries[0].targetKind === 'bot') ? 'is-bot' : 'is-accent'}` }, '待确认')

      const renderOpPill = op => {
        if (op === 'create') return h('span', { className: 'kode-dr-op-pill is-add' }, '+ 新增')
        if (op === 'update') return h('span', { className: 'kode-dr-op-pill is-mod' }, '~ 修改')
        return h('span', { className: 'kode-dr-op-pill is-del' }, '- 删除')
      }

      const renderGovernanceTags = role => {
        const tags = []
        if (role.permissionCeiling) {
          tags.push(h('span', { key: 'ceil', className: 'kode-dr-tag' }, kodeT('权限上限：{label}', { label: formatCeiling(role.permissionCeiling) })))
        }
        if (role.readOnly === true) {
          tags.push(h('span', { key: 'ro', className: 'kode-dr-tag is-ok' }, '只读模式：开启'))
        } else if (role.readOnly === false) {
          tags.push(h('span', { key: 'ro', className: 'kode-dr-tag' }, '只读模式：关闭'))
        }
        if (role.maxDepth != null) {
          tags.push(h('span', { key: 'md', className: 'kode-dr-tag is-mono' }, `maxDepth: ${role.maxDepth}`))
        }
        if (role.maxChildren != null) {
          tags.push(h('span', { key: 'mc', className: 'kode-dr-tag is-mono' }, `maxChildren: ${role.maxChildren}`))
        }
        if (!tags.length) {
          tags.push(h('span', { key: 'default-gov', className: 'kode-dr-tag' }, '权限与深度：继承默认'))
        }
        return tags
      }

      const renderSingleTargetAvatar = (role, profile, bot) => {
        if (role.targetKind === 'bot') {
          if (bot && deps.BotAvatar) {
            return h('span', { className: 'kode-dr-mini-av-wrap', 'aria-hidden': true },
              h(deps.BotAvatar, { bot, host: 'local', size: 24, showStatus: false }))
          }
          const mono = Array.from(String(bot?.name || role.botId || '伙').trim())[0] || '伙'
          return h('span', { className: 'kode-dr-mini-av is-bot', 'aria-hidden': true }, mono)
        }
        if (deps.AgentAvatar) {
          const avProfile = typeof deps.delegationRoleAvatarProfile === 'function'
            ? deps.delegationRoleAvatarProfile(role.profileId, role.model || '', profiles, avatarRules?.rules, avatarLibrary?.avatars)
            : (profile || { id: role.profileId, name: role.profileId, type: 'custom' })
          return h('span', { className: 'kode-dr-mini-av-wrap', 'aria-hidden': true },
            h(deps.AgentAvatar, { profile: avProfile, host: 'local', size: 24 }))
        }
        const mono = String(profile?.name || role.profileId || 'AG').replace(/[\s._\-/]+/g, '').slice(0, 2).toUpperCase() || 'AG'
        return h('span', { className: 'kode-dr-mini-av is-agent', 'aria-hidden': true }, mono)
      }

      const revLabel = serverState.revision !== null ? `r${serverState.revision}` : (proposal.baseRevision !== null ? `r${proposal.baseRevision}` : 'r?')

      // ── Single-Create A1-Family Spec Card Body ──
      const renderSingleCreateBody = () => {
        const entry = displayEntries[0]
        const role = entry.after
        const isBot = entry.targetKind === 'bot'
        const profile = profileMap.get(role.profileId) || null
        const bot = botMap.get(role.botId) || null
        const rowErr = effectiveEntryError(entry)
        const descOpen = expandedDesc.has(entry.key)
        const needsClamp = (role.description || '').length > 72 || (role.description || '').includes('\n')
        const configEntries = role.modelConfig ? Object.entries(role.modelConfig) : []

        return h(React.Fragment, null,
          h('div', { className: 'kode-dr-spec-grid' },
            h('div', { className: 'kode-dr-spec-cell' },
              h('span', { className: 'kode-dr-sec-label' }, isBot ? '目标伙伴（bot_id）' : '绑定 Agent 与模型'),
              h('div', { className: 'kode-dr-target-row' },
                renderSingleTargetAvatar(role, profile, bot),
                h('div', { className: 'kode-dr-target-copy' },
                  h('strong', { title: isBot ? (bot?.name || role.botId) : (profile?.name || role.profileId) },
                    isBot ? (bot?.name ? `@${bot.name}` : role.botId) : (profile?.name || role.profileId)),
                  h('span', { title: isBot ? role.botId : `${role.profileId}${role.model ? ` · ${role.model}` : ''}` },
                    isBot
                      ? `${role.botId} · 跟随伙伴默认模型`
                      : `${role.profileId}${role.model ? ` · ${role.model}` : ' · 跟随默认模型'}`))),
              h('div', { className: 'kode-dr-tag-wrap' },
                ...(isBot
                  ? [
                    h('span', { key: 'mode', className: 'kode-dr-tag is-accent' },
                      role.botSessionMode === 'main' ? '发到伙伴主会话 (main)' : '开新子会话 (child)'),
                    h('span', { key: 'nofb', className: 'kode-dr-tag' }, '精确路由 · 无静默降级'),
                  ]
                  : [
                    role.reasoningEffort && h('span', { key: 'eff', className: 'kode-dr-tag is-mono' }, `reasoning: ${role.reasoningEffort}`),
                    role.fast === true && h('span', { key: 'fast', className: 'kode-dr-tag is-accent' }, 'Fast: 开启'),
                    role.fast === false && h('span', { key: 'fast', className: 'kode-dr-tag' }, 'Fast: 关闭'),
                    ...configEntries.map(([k, v]) => h('span', { key: `cfg:${k}`, className: 'kode-dr-tag is-mono' }, `${k}: ${String(v)}`)),
                  ].filter(Boolean)))),
            h('div', { className: 'kode-dr-spec-cell' },
              h('span', { className: 'kode-dr-sec-label' }, '治理与边界'),
              h('div', { className: 'kode-dr-tag-wrap' }, ...renderGovernanceTags(role)))),
          h('div', { className: 'kode-dr-desc-box' },
            h('div', { className: 'kode-dr-desc-head' },
              h('span', { className: 'kode-dr-sec-label' }, '职责描述（模型匹配触发依据）'),
              needsClamp && h('button', {
                type: 'button',
                className: 'kode-dr-text-toggle',
                'aria-expanded': descOpen,
                onClick: () => toggleDesc(entry.key),
              }, descOpen ? '收起 ▴' : '展开全部 ▾')),
            h('p', { className: `kode-dr-desc-text${needsClamp && !descOpen ? ' is-clamped' : ''}` }, role.description)),
          rowErr && h('div', { className: 'kode-dr-notice is-err', role: 'alert' },
            h('span', { 'aria-hidden': true }, '!'),
            h('div', { className: 'kode-dr-notice-copy' }, rowErr)))
      }

      // ── Bot-Scope Policy Diff Block ──
      const renderBotPolicyBlock = () => {
        if (!isBotScope || displayPolicyDiffs.length === 0) return null
        if (proposal.resetToGlobal) {
          const resetDiff = displayPolicyDiffs[0]
          return h('div', { className: 'kode-dr-item is-del', 'data-op': 'reset', 'data-bot-id': proposal.botId },
            h('div', { className: 'kode-dr-item-main' },
              h('div', { className: 'kode-dr-item-head' },
                h('div', { className: 'kode-dr-item-title-group' },
                  h('span', { className: 'kode-dr-op-pill is-del' }, kodeT('↺ 重置')),
                  h('span', { className: 'kode-dr-item-name' }, kodeT('重置为继承全局')),
                  h('span', { className: 'kode-dr-tag is-mono' }, 'delegation: null')),
                h('div', { className: 'kode-dr-item-meta' },
                  h('span', { className: 'kode-dr-tag is-bot' }, kodeT('伙伴委派策略')))),
              h('div', { className: 'kode-dr-diff-list' },
                h('div', { className: 'kode-dr-diff-line' },
                  h('span', { className: 'kode-dr-diff-key' }, resetDiff.label),
                  h('span', { className: 'kode-dr-diff-old', title: resetDiff.old }, resetDiff.old),
                  h('span', { className: 'kode-dr-diff-arrow', 'aria-hidden': true }, '→'),
                  h('span', { className: 'kode-dr-diff-new', title: resetDiff.next }, resetDiff.next))),
              h('p', { className: 'kode-dr-desc-text' }, kodeT('确认后将清除该伙伴的独立委派覆写（delegation: null），恢复自动继承全局最新委派职责与触发规则。'))))
        }
        return h('div', { className: 'kode-dr-item is-mod', 'data-op': 'policy', 'data-bot-id': proposal.botId },
          h('div', { className: 'kode-dr-item-main' },
            h('div', { className: 'kode-dr-item-head' },
              h('div', { className: 'kode-dr-item-title-group' },
                h('span', { className: 'kode-dr-op-pill is-mod' }, kodeT('~ 策略')),
                h('span', { className: 'kode-dr-item-name' }, kodeT('伙伴策略变更'))),
              h('div', { className: 'kode-dr-item-meta' },
                h('span', { className: 'kode-dr-tag is-bot' }, kodeT('伙伴委派策略')))),
            h('div', { className: 'kode-dr-diff-list' },
              ...displayPolicyDiffs.map(d => h('div', { key: d.field, className: 'kode-dr-diff-line' },
                h('span', { className: 'kode-dr-diff-key' }, d.label),
                h('span', { className: 'kode-dr-diff-old', title: d.old }, d.old),
                h('span', { className: 'kode-dr-diff-arrow', 'aria-hidden': true }, '→'),
                h('span', { className: 'kode-dr-diff-new', title: d.next }, d.next))))))
      }

      // ── Batch / Mixed Semantic Diff Ledger Body ──
      const renderLedgerItem = entry => {
        const isChecked = checkedKeys.has(entry.key)
        const rowErr = effectiveEntryError(entry)
        const descOpen = expandedDesc.has(entry.key)
        const itemOpClass = entry.op === 'create' ? 'is-add' : entry.op === 'update' ? 'is-mod' : 'is-del'
        const showCheckbox = entries.length > 1 && isEditable
        const kindTag = entry.targetKind === 'bot'
          ? h('span', { className: 'kode-dr-tag is-bot' }, '伙伴承接')
          : h('span', { className: 'kode-dr-tag is-accent' }, '模型直跑')

        let detail = null
        if (entry.op === 'create') {
          const role = entry.after
          const profile = profileMap.get(role.profileId)
          const bot = botMap.get(role.botId)
          const descLong = (role.description || '').length > 68 || (role.description || '').includes('\n')
          detail = h(React.Fragment, null,
            h('div', { className: 'kode-dr-item-meta' },
              ...(entry.targetKind === 'bot'
                ? [
                  h('span', { key: 't', className: 'kode-dr-tag is-bot' }, bot?.name ? `@${bot.name}` : role.botId),
                  h('span', { key: 'm', className: 'kode-dr-tag' }, role.botSessionMode === 'main' ? '主会话 (main)' : '子会话 (child)'),
                ]
                : [
                  h('span', { key: 'p', className: 'kode-dr-tag' }, profile?.name || role.profileId),
                  role.model && h('span', { key: 'mo', className: 'kode-dr-tag is-mono' }, role.model),
                  role.reasoningEffort && h('span', { key: 'ef', className: 'kode-dr-tag is-mono' }, `reasoning: ${role.reasoningEffort}`),
                  role.fast === true && h('span', { key: 'fa', className: 'kode-dr-tag is-accent' }, 'Fast'),
                ].filter(Boolean)),
              role.permissionCeiling && h('span', { key: 'pc', className: 'kode-dr-tag' }, `权限: ${role.permissionCeiling}`),
              role.readOnly === true && h('span', { key: 'ro', className: 'kode-dr-tag is-ok' }, '只读'),
              role.maxDepth != null && h('span', { key: 'md', className: 'kode-dr-tag is-mono' }, `maxDepth=${role.maxDepth}`)),
            h('p', { className: `kode-dr-desc-text${descLong && !descOpen ? ' is-clamped' : ''}` }, role.description),
            descLong && h('button', {
              type: 'button',
              className: 'kode-dr-text-toggle',
              'aria-expanded': descOpen,
              onClick: () => toggleDesc(entry.key),
            }, descOpen ? '收起描述 ▴' : '展开描述 ▾'))
        } else if (entry.op === 'update') {
          detail = h(React.Fragment, null,
            entry.diffs.length > 0 && h('div', { className: 'kode-dr-diff-list' },
              ...entry.diffs.map(d => h('div', { key: d.field, className: 'kode-dr-diff-line' },
                h('span', { className: 'kode-dr-diff-key' }, d.label),
                h('span', { className: 'kode-dr-diff-old', title: d.old }, d.old),
                h('span', { className: 'kode-dr-diff-arrow', 'aria-hidden': true }, '→'),
                h('span', { className: 'kode-dr-diff-new', title: d.next }, d.next)))),
            entry.noOp && !rowErr && h('span', { className: 'kode-dr-tag' }, '与当前服务端配置一致（无字段变化）'),
            entry.descChanged && h('div', { className: 'kode-dr-diff-desc-wrap' },
              h('button', {
                type: 'button',
                className: 'kode-dr-text-toggle',
                'aria-expanded': descOpen,
                onClick: () => toggleDesc(entry.key),
              }, descOpen ? '收起描述变更 ▴' : '展开描述变更 Diff ▾'),
              descOpen && h('div', { className: 'kode-dr-diff-desc-panel' },
                h('div', { className: 'kode-dr-diff-desc-old' }, kodeT('旧：{text}', { text: entry.before?.description || '' })),
                h('div', { className: 'kode-dr-diff-desc-new' }, kodeT('新：{text}', { text: entry.after?.description || '' })))))
        } else {
          // delete
          const before = entry.before
          detail = h(React.Fragment, null,
            h('div', { className: 'kode-dr-item-meta' },
              before && h('span', { className: 'kode-dr-tag' }, formatTargetSummary(before, profileMap, botMap)),
              h('span', { className: 'kode-dr-tag is-err' }, '确认后将从职责列表移除')),
            before?.description && h('p', { className: 'kode-dr-desc-text is-muted is-clamped' }, before.description))
        }

        return h('div', {
          key: entry.key,
          className: `kode-dr-item ${itemOpClass}${showCheckbox && !isChecked ? ' is-unchecked' : ''}${rowErr ? ' is-item-err' : ''}`,
          'data-op': entry.op,
          'data-role-id': entry.roleId,
        },
        showCheckbox && h('input', {
          type: 'checkbox',
          className: 'kode-dr-check',
          checked: isChecked,
          disabled: !isEditable,
          'aria-label': kodeT('选择应用 {name}', { name: entry.displayName }),
          onChange: () => toggleCheck(entry.key),
        }),
        h('div', { className: 'kode-dr-item-main' },
          h('div', { className: 'kode-dr-item-head' },
            h('div', { className: 'kode-dr-item-title-group' },
              renderOpPill(entry.op),
              h('span', { className: 'kode-dr-item-name' }, entry.displayName),
              h('span', { className: 'kode-dr-tag is-mono' }, entry.roleId)),
            h('div', { className: 'kode-dr-item-meta' }, kindTag)),
          detail,
          rowErr && h('div', { className: 'kode-dr-item-err-msg', role: 'alert' },
            `⚠ ${rowErr}`,
            entries.length > 1 && isChecked ? ' 可取消勾选此项以先应用其余有效变更。' : '')))
      }

      const defaultTitle = isBotScope
        ? (proposal.resetToGlobal ? kodeT('重置伙伴委派为继承全局') : (isSingleCreate ? entries[0].displayName : kodeT('更新伙伴委派配置')))
        : (isSingleCreate ? entries[0].displayName : '批量更新委派职责列表')
      const headTitle = proposal.title || defaultTitle
      const botModeLabel = targetBot?.delegation != null ? kodeT('伙伴独立配置') : kodeT('当前继承全局')
      const headSub = isBotScope
        ? (isApplied
          ? (runState.resetToGlobal
            ? kodeT('已将伙伴 @{name} 重置为继承全局委派配置', { name: targetBotName })
            : kodeT('已写入伙伴 @{name} 委派配置 · 共应用 {n} 项变更', { name: targetBotName, n: runState.appliedCount ?? 0 }))
          : isConflict
            ? kodeT('伙伴 @{name} 的配置已在别处更新，请重新加载最新配置并重算 Diff 后确认', { name: targetBotName })
            : proposal.resetToGlobal
              ? kodeT('作用域：伙伴 @{name}（{id}）· 将重置为继承全局委派配置', { name: targetBotName, id: proposal.botId })
              : isSingleCreate
                ? kodeT('将新增至伙伴 @{name}（{id}）委派职责 · role_id: {roleId}', { name: targetBotName, id: proposal.botId, roleId: entries[0].roleId })
                : kodeT('作用域：伙伴 @{name}（{id}）· {mode}', { name: targetBotName, id: proposal.botId, mode: botModeLabel }))
        : (isApplied
          ? kodeT('已写入全局委派职责（r{from} → r{to}）· 共应用 {n} 项变更', {
            from: runState.beforeRevision ?? 0,
            to: runState.afterRevision ?? 0,
            n: runState.appliedCount ?? 0,
          })
          : isConflict
            ? kodeT('提案基于 r{rev}，但委派设置已在别处更新，请重算 Diff 后确认', { rev: runState.beforeRevision ?? serverState.revision ?? 0 })
            : isSingleCreate
              ? kodeT('将新增至全局委派职责 · role_id: {id}', { id: entries[0].roleId })
              : kodeT('作用域：全局委派职责 · 当前基准 {rev}', { rev: revLabel }))

      const displayCounts = isApplied && runState.appliedCounts ? runState.appliedCounts : counts
      const headRightPills = isSingleCreate
        ? [
          h('span', { key: 'kind', className: `kode-dr-tag ${displayEntries[0].targetKind === 'bot' ? 'is-bot' : 'is-accent'}` },
            displayEntries[0].targetKind === 'bot' ? '伙伴承接' : '模型直跑'),
          h('span', { key: 'en', className: `kode-dr-tag ${displayEntries[0].after.enabled !== false ? 'is-ok' : ''}` },
            displayEntries[0].after.enabled !== false ? '默认启用' : '默认停用'),
        ]
        : [
          isBotScope && proposal.resetToGlobal && h('span', { key: 'rst', className: 'kode-dr-op-pill is-del' }, kodeT('↺ 重置')),
          isBotScope && !proposal.resetToGlobal && displayPolicyDiffs.length > 0 && h('span', { key: 'pol', className: 'kode-dr-op-pill is-mod' }, kodeT('~ 策略')),
          displayCounts.create > 0 && h('span', { key: 'c', className: 'kode-dr-op-pill is-add' }, kodeT('+{n} 新增', { n: displayCounts.create })),
          displayCounts.update > 0 && h('span', { key: 'u', className: 'kode-dr-op-pill is-mod' }, kodeT('~{n} 修改', { n: displayCounts.update })),
          displayCounts.delete > 0 && h('span', { key: 'd', className: 'kode-dr-op-pill is-del' }, kodeT('-{n} 删除', { n: displayCounts.delete })),
        ].filter(Boolean)

      const validSubsetCount = !isSingleCreate && !scopeError && hasAnyCheckedError
        ? validUncheckedOrChecked.length
        : 0

      const footerNote = isApplied
        ? h('span', { className: 'kode-dr-footer-note is-ok' },
          isBotScope
            ? kodeT('✓ 伙伴 @{name} 委派配置已更新', { name: targetBotName })
            : kodeT('✓ 职责列表已更新（r{rev}）', { rev: runState.afterRevision ?? serverState.revision ?? 0 }))
        : isApplying
          ? h('span', { className: 'kode-dr-footer-note', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'kode-dr-dot is-blue is-pulse', 'aria-hidden': true }),
            isBotScope
              ? kodeT('正在校验并写入伙伴 @{name} 配置…', { name: targetBotName })
              : kodeT('正在校验并写入 {rev}…', { rev: revLabel }))
          : isConflict
            ? h('span', { className: 'kode-dr-footer-note is-warn' }, 'HTTP 409 · 乐观锁保护，未覆盖最新保存')
            : showErrorVisual
              ? h('span', { className: 'kode-dr-footer-note is-err' },
                !scopeError && entries.length > 1 ? '存在校验异常项：可取消勾选异常项后应用有效项' : '校验失败 · 未写入配置')
              : allCheckedNoOp
                ? h('span', { className: 'kode-dr-footer-note' }, '与当前服务端配置一致（无字段变化）')
                : h('span', { className: 'kode-dr-footer-note' },
                  isBotScope
                    ? kodeT('写入伙伴 @{name} 配置（/api/kode/bots）', { name: targetBotName })
                    : (isSingleCreate
                      ? kodeT('写入 /api/kode/delegation-roles（基于 {rev}）', { rev: revLabel })
                      : kodeT('已选 {selected}/{total} 项 · 原子写入（基于 {rev}）', { selected: checkedEntries.length, total: entries.length, rev: revLabel })))

      const primaryActionLabel = isApplying
        ? '应用中…'
        : isBotScope
          ? (proposal.resetToGlobal
            ? kodeT('确认重置为继承全局')
            : isSingleCreate
              ? '确认添加职责'
              : (entries.length === 0 || (checkedEntries.length === 0 && hasPolicyChanges))
                ? kodeT('确认应用伙伴配置')
                : kodeT('应用已选 ({n})', { n: checkedEntries.length }))
          : (isSingleCreate
            ? '确认添加职责'
            : kodeT('应用已选 ({n})', { n: checkedEntries.length }))

      const footerActions = isApplied
        ? h('div', { className: 'kode-dr-footer-actions' },
          h(Button, { variant: 'outline', size: 'sm', onClick: openDelegationSettings },
            isBotScope ? kodeT('去伙伴设置查看 ↗') : '去设置查看 ↗'))
        : isConflict
          ? h('div', { className: 'kode-dr-footer-actions' },
            h(Button, { variant: 'outline', size: 'sm', onClick: openDelegationSettings },
              isBotScope ? kodeT('去伙伴设置查看') : '去设置查看'),
            h(Button, { variant: 'primary', size: 'sm', disabled: reloadingConflict, onClick: () => void recomputeFromLatest() },
              reloadingConflict
                ? '正在拉取…'
                : (isBotScope ? kodeT('重新加载伙伴配置并重算 Diff') : '基于最新 revision 重算 Diff')))
          : h('div', { className: 'kode-dr-footer-actions' },
            h(Button, {
              variant: 'outline',
              size: 'sm',
              disabled: isApplying,
              onClick: () => publishRun({ phase: 'dismissed' }),
            }, isSingleCreate ? '取消' : '暂不应用'),
            validSubsetCount > 0 && isEditable && h(Button, {
              variant: 'outline',
              size: 'sm',
              onClick: applyValidSubset,
            }, kodeT('仅应用有效项 ({n})', { n: validSubsetCount })),
            h(Button, {
              variant: 'primary',
              size: 'sm',
              disabled: isApplying || !serverReady || Boolean(scopeError) || !hasSelection || hasAnyCheckedError || allCheckedNoOp,
              onClick: () => void executeApply(),
            }, primaryActionLabel))

      const appliedSuccessText = isBotScope
        ? (runState.resetToGlobal
          ? kodeT('已将伙伴 @{name} 重置为继承全局委派配置，后续将跟随全局职责与触发规则生效。', { name: targetBotName })
          : runState.auditIssues === 0
            ? kodeT('已写入伙伴 @{name} 最新委派配置，当前共 {n} 条启用职责，路由体检全部健康。', { name: targetBotName, n: runState.enabledTotal ?? 0 })
            : runState.auditIssues > 0
              ? kodeT('已写入伙伴 @{name} 最新委派配置，但路由体检发现 {n} 项告警，建议前往伙伴设置查看。', { name: targetBotName, n: runState.auditIssues })
              : kodeT('已写入伙伴 @{name} 最新委派配置，当前共 {n} 条启用职责，后续新委派即时生效。', { name: targetBotName, n: runState.enabledTotal ?? 0 }))
        : (runState.auditIssues === 0
          ? kodeT('已原子写入最新职责配置，当前共 {n} 条启用职责，路由体检全部健康。', { n: runState.enabledTotal ?? 0 })
          : runState.auditIssues > 0
            ? kodeT('已原子写入最新职责配置，但路由体检发现 {n} 项告警，建议前往设置页查看。', { n: runState.auditIssues })
            : kodeT('已原子写入最新职责配置，当前共 {n} 条启用职责，后续新委派即时生效。', { n: runState.enabledTotal ?? 0 }))

      return h('div', {
        className: `kode-dr-card${cardTone}`,
        'data-phase': phase,
        'data-mode': isSingleCreate ? 'single' : 'batch',
        'data-scope': proposal.scope,
        ...(isBotScope ? { 'data-bot-id': proposal.botId } : {}),
      },
      h('div', { className: `kode-dr-topband${topBandTone}`, 'aria-hidden': true }),
      isApplying && h('div', { className: 'kode-dr-progress', 'aria-hidden': true }, h('div', { className: 'kode-dr-progress-fill' })),
      h('div', { className: 'kode-dr-head' },
        h('div', { className: 'kode-dr-head-id' },
          h('span', { className: `kode-dr-icon${iconTone}`, 'aria-hidden': true }, iconGlyph),
          h('div', { className: 'kode-dr-titles' },
            h('div', { className: 'kode-dr-name-row' },
              h('h3', { className: 'kode-dr-name', title: headTitle }, headTitle),
              isSingleCreate && renderOpPill('create'),
              scopeBadge,
              phaseBadge),
            h('p', { className: 'kode-dr-sub' }, headSub))),
        headRightPills.length > 0 && h('div', { className: 'kode-dr-head-right' }, ...headRightPills)),
      h('div', { className: 'kode-dr-body' },
        hasLoadError && h('div', { className: 'kode-dr-notice is-err', role: 'alert' },
          h('span', { 'aria-hidden': true }, '!'),
          h('div', { className: 'kode-dr-notice-copy' }, serverState.error),
          h(Button, { variant: 'outline', size: 'sm', onClick: () => void loadServerState() }, '重新加载')),
        scopeError && h('div', { className: 'kode-dr-notice is-err', role: 'alert' },
          h('span', { 'aria-hidden': true }, '!'),
          h('div', { className: 'kode-dr-notice-copy' }, scopeError)),
        isConflict && h('div', { className: 'kode-dr-notice is-warn', role: 'alert' },
          h('span', { 'aria-hidden': true }, '⚠'),
          h('div', { className: 'kode-dr-notice-copy' },
            h('strong', null, '版本冲突（409）：'),
            runState.conflictMessage || (isBotScope
              ? kodeT('伙伴配置已在别处更新，未覆盖最新保存。点击下方按钮将拉取最新伙伴配置并重新计算 Diff。')
              : '职责配置已更新，未覆盖最新保存。点击下方按钮将拉取最新职责列表并重新计算 Diff。'))),
        !isConflict && !isApplied && (runState.recomputedRevision != null || runState.recomputedBot) && h('div', { className: 'kode-dr-notice is-ok', role: 'status' },
          h('span', { 'aria-hidden': true }, '✓'),
          h('div', { className: 'kode-dr-notice-copy' },
            isBotScope
              ? (runState.recomputedRevision != null
                ? kodeT('已基于伙伴最新配置（r{rev}）重算 Diff，确认无误后即可应用。', { rev: runState.recomputedRevision })
                : kodeT('已重新拉取伙伴最新配置并重算 Diff，确认无误后即可应用。'))
              : kodeT('已基于服务端最新 r{rev} 重算 Diff，确认无误后即可应用。', { rev: runState.recomputedRevision }))),
        !isConflict && !isApplied && runState.recomputedRevision == null && revisionChangedFromProposal && h('div', { className: 'kode-dr-notice is-warn', role: 'status' },
          h('span', { 'aria-hidden': true }, '⚠'),
          h('div', { className: 'kode-dr-notice-copy' },
            kodeT('提示：提案原基于 r{from}，当前已基于服务端最新 r{to} 重新比对 Diff。', { from: proposal.baseRevision, to: serverState.revision }))),
        isApplied && h('div', { className: 'kode-dr-notice is-ok', role: 'status' },
          h('span', { 'aria-hidden': true }, '✓'),
          h('div', { className: 'kode-dr-notice-copy' }, appliedSuccessText)),
        hasSubmitError && !Object.keys(serverRowErrors).length && h('div', { className: 'kode-dr-notice is-err', role: 'alert' },
          h('span', { 'aria-hidden': true }, '!'),
          h('div', { className: 'kode-dr-notice-copy' }, runState.submitError)),
        isSingleCreate
          ? renderSingleCreateBody()
          : h(React.Fragment, null,
            renderBotPolicyBlock(),
            entries.length > 1 && isEditable && h('div', { className: 'kode-dr-toolbar' },
              h('span', { className: 'kode-dr-sec-label' },
                kodeT('变更明细（已选 {selected}/{total}）', { selected: checkedEntries.length, total: entries.length })),
              h('button', {
                type: 'button',
                className: 'kode-dr-text-toggle',
                onClick: toggleAll,
              }, checkedKeys.size === entries.length ? '全部取消勾选' : '全选全部变更')),
            displayEntries.length > 0 && h('div', { className: 'kode-dr-list' }, ...displayEntries.map(renderLedgerItem)))),
      h('div', { className: 'kode-dr-footer' }, footerNote, footerActions))
    }

    return {
      DelegationRolesProposalCard,
      clearProposalRuns: () => proposalRuns.clear(),
      getProposalRun: targetCode => proposalRuns.get(targetCode)?.state ?? null,
    }
  }

  return {
    parseDelegationRolesProposal,
    computeDelegationRolesDiff,
    mergeSelectedDelegationOperations,
    buildBotDelegationPayload,
    matchServerErrorToEntry,
    cleanRoleForSubmit,
    applyPatchToRole,
    buildDelegationRolesCardComponent,
  }
}

const defaultKit = createDelegationRolesProposalKit()
export const {
  parseDelegationRolesProposal,
  computeDelegationRolesDiff,
  mergeSelectedDelegationOperations,
  buildBotDelegationPayload,
  matchServerErrorToEntry,
  cleanRoleForSubmit,
  applyPatchToRole,
  buildDelegationRolesCardComponent,
} = defaultKit
