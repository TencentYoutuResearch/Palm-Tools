import { z } from 'zod'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'

const optionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
const optionValue = z.string().min(1).max(256).regex(/^[^\p{Cc}]+$/u)
const modelConfigSchema = z.record(optionId, optionValue)
const preferenceSchema = z.object({ provider: z.string().min(1), model: z.string().min(1), modelConfig: modelConfigSchema })
const schema = z.object({ preferences: z.array(preferenceSchema) })
const recordType = 'plugin:kode/model-config'
const sameRoute = (row, selection) => row.provider === selection?.provider && row.model === selection?.model

export const modelConfigProjection = {
  key: 'kodeModelConfig', stateVersion: 1, stateSchema: schema,
  init: () => ({ preferences: [] }),
  apply(state, event) {
    if (event.type !== recordType) return state
    const preference = preferenceSchema.safeParse(event.data)
    if (!preference.success) return state
    return { preferences: [...state.preferences.filter(row => !sameRoute(row, preference.data)), preference.data] }
  },
  wire: { viewSchema: schema, view: state => state },
}

export function normalizeModelConfig(input) {
  const result = modelConfigSchema.safeParse(input)
  if (!result.success) throw new Error('模型参数必须是选项 ID 到字符串值的映射。')
  return result.data
}

export function modelConfigPreference(state, selection) {
  return state?.preferences?.findLast(row => sameRoute(row, selection))?.modelConfig
}

export function appendModelConfigPreference(session, selection, modelConfig) {
  return appendPluginRecord(session, recordType, { provider: selection.provider, model: selection.model, modelConfig })
}

export function validateModelConfig(model, input) {
  const values = normalizeModelConfig(input)
  for (const [id, value] of Object.entries(values)) {
    const option = model.modelConfigOptions?.find(option => option.id === id)
    if (!option?.options.some(row => row.value === value)) throw new Error(`此模型未公布参数 ${id} 的值，请重新选择。`)
  }
  return values
}

export function effectiveModelConfig(model, ...preferences) {
  if (!model?.modelConfigOptions?.length) return undefined
  return Object.fromEntries(model.modelConfigOptions.flatMap(option => {
    const value = preferences.find(values => values && Object.hasOwn(values, option.id) && option.options.some(row => row.value === values[option.id]))?.[option.id] ?? option.defaultValue
    return value === undefined ? [] : [[option.id, value]]
  }))
}
