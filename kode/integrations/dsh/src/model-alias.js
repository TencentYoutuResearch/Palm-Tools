import { effectiveModelConfig, normalizeModelConfig, validateModelConfig } from './model-config.js'

/** Resolve only identities or unique advertised labels; never guess another model. */
export function resolveAdvertisedModel(models, requested) {
  const exact = models.find(m => (m.id ?? m.modelId ?? m.value) === requested)
  if (exact) return exact.id ?? exact.modelId ?? exact.value
  const normalize = value => String(value ?? '').trim().toLocaleLowerCase()
  const wanted = normalize(requested)
  const matches = models.filter(m => [m.id, m.modelId, m.value, m.name, m.displayName, ...(m.aliases ?? [])].some(value => value != null && normalize(value) === wanted))
  if (matches.length === 1) return matches[0].id ?? matches[0].modelId ?? matches[0].value
  throw new Error(matches.length ? '模型名称对应多个选项，请选择完整模型标识。' : '此 Agent 未公布该模型，请从模型列表重新选择。')
}

/** Cursor's variant picker wrote the full parameter assignment into the model ID. */
export function cursorModelVariant(id) {
  const match = typeof id === 'string' && /^([^\[\]]+)\[([^\[\]]+)\]$/.exec(id)
  if (!match) return undefined
  const pairs = match[2].split(',').map(part => /^([A-Za-z0-9_.-]+)=([^=,]+)$/.exec(part.trim()))
  if (pairs.some(pair => !pair)) return undefined
  const parameters = Object.fromEntries(pairs.map(([, key, value]) => [key, value.trim()]))
  if (Object.keys(parameters).length !== pairs.length) return undefined
  const { reasoning_effort, reasoning, effort, thinking, thought_level, fast, ...modelConfig } = parameters
  return { model: match[1], parameters, reasoningEffort: reasoning_effort ?? reasoning ?? effort ?? thinking ?? thought_level, fast: fast === 'true' ? true : fast === 'false' ? false : undefined, modelConfig }
}

export function resolveModelIntent(models, requested, { cursor = false, exact = false } = {}) {
  const advertised = id => models.find(row => row.id === id)
  if (!advertised(requested) && cursor) {
    const variant = cursorModelVariant(requested)
    if (variant && advertised(variant.model)) return variant
  }
  if (exact && !advertised(requested)) throw new Error('The selected model is no longer advertised by this Agent on this Host')
  return { model: resolveAdvertisedModel(models, requested) }
}

export function creationModelPreference(defaults, model, reasoningEffort, { fast, modelConfig } = {}) {
  // An explicit model starts a new route; never apply another model's defaults.
  let preference = model === undefined ? defaults : { model }
  if (reasoningEffort !== undefined) preference = { ...preference, reasoningEffort }
  if (fast !== undefined) preference = { ...preference, fast }
  if (modelConfig !== undefined) preference = { ...preference, modelConfig: { ...preference?.modelConfig, ...normalizeModelConfig(modelConfig) } }
  return preference
}

/** Resolve one advertised new-session default, including both Fast transports. */
export function resolveDefaultSelection(models, preference, fallbackModel, options) {
  const requested = preference?.model ?? fallbackModel ?? models.find(row => row.isDefault)?.id ?? models[0]?.id
  if (!requested) throw new Error('此 Agent 未返回可用模型。')
  const intent = resolveModelIntent(models, requested, options)
  let model = intent.model, selected = models.find(row => row.id === model)
  const fast = preference?.fast !== undefined ? preference.fast : selected.fastCapability ? intent.fast : undefined
  if (fast !== undefined) {
    if (typeof fast !== 'boolean') throw new Error('Fast 必须是布尔值。')
    const capability = selected.fastCapability
    if (!capability) throw new Error('此模型未公布 Fast 模式。')
    if (capability.transport === 'model-variant') {
      model = resolveAdvertisedModel(models, fast ? capability.fastModelId : capability.standardModelId)
      selected = models.find(row => row.id === model)
    }
  }
  if (preference?.reasoningEffort !== undefined && (typeof preference.reasoningEffort !== 'string' || !preference.reasoningEffort.trim())) throw new Error('推理强度无效。')
  const supportsEffort = value => selected.reasoningEfforts?.some(row => row.id === value)
  let reasoningEffort = preference?.reasoningEffort ?? (supportsEffort(intent.reasoningEffort) ? intent.reasoningEffort : selected.defaultReasoningEffort)
  if (!selected.reasoningEfforts?.length && (options?.explicitReasoningEffort === false || ['default', 'enabled'].includes(reasoningEffort))) {
    reasoningEffort = undefined
  }
  if (reasoningEffort && !supportsEffort(reasoningEffort)) throw new Error('此模型未公布该推理强度，请重新选择。')
  const explicitConfig = preference?.modelConfig === undefined ? undefined : validateModelConfig(selected, preference.modelConfig)
  const previous = options?.previous
  const previousVariant = options?.cursor && cursorModelVariant(previous?.model)
  const sameModel = previous?.model === model || previousVariant?.model === model
  const modelConfig = effectiveModelConfig(selected, explicitConfig, intent.modelConfig, sameModel ? previous?.modelConfig : undefined, sameModel ? previousVariant?.modelConfig : undefined)
  return {
    model, ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(selected.fastCapability ? { fast: fast ?? selected.fastCapability.defaultEnabled ?? false } : {}),
    ...(modelConfig ? { modelConfig } : {}),
  }
}
