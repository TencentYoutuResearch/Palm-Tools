import { z } from 'zod'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'

export const BOT_CONFIG_SYNC_SOURCE = 'kode-config-sync'
const recordType = 'plugin:kode/bot-main-prompt'
const stateSchema = z.object({
  applied: z.object({ botId: z.string().min(1), hash: z.string().regex(/^[a-f0-9]{64}$/) }).nullable(),
})

export const botMainPromptProjection = {
  key: 'kodeBotMainPrompt', stateVersion: 1, stateSchema,
  init: () => ({ applied: null }),
  apply: (state, event) => {
    if (event.type !== recordType) return state
    const record = stateSchema.safeParse({ applied: event.data })
    return record.success ? record.data : state
  },
  // Older sessions have no record and need a sync to establish a baseline.
  wire: { viewSchema: stateSchema.shape.applied, view: state => state.applied },
}

export function recordBotMainPrompt(session, prompt) {
  appendPluginRecord(session, recordType, prompt)
}
