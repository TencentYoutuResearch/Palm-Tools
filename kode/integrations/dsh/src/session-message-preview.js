import { z } from 'zod'
import { isSessionClear } from './session-clear.js'

const maxCharacters = 100
const previewSchema = z.object({ text: z.string().max(maxCharacters * 2), role: z.enum(['user', 'assistant']), ts: z.number() })

function textPreview(content) {
  let text = '', length = 0, space = false
  for (const block of content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    for (const char of block.text) {
      if (/\s/u.test(char)) { space = Boolean(length); continue }
      if (length + Number(space) >= maxCharacters) return text
      if (space) { text += ' '; length++ }
      text += char; length++; space = false
    }
    space = Boolean(length)
  }
  return text
}

function updatePreview(state, event) {
  if (isSessionClear(event)) return null
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return state
  const role = event.type === 'user/message' ? 'user' : 'assistant'
  const message = role === 'user' ? event.data : event.data?.message
  if (!message || !Number.isFinite(event.time)) return state
  if (role === 'user' && !['user', 'human'].includes(message.source?.kind)) {
    // Compaction rewrites the model surface, but keeps the visible transcript.
    return state
  }
  const text = textPreview(message.content)
  return text ? { text, role, ts: event.time } : state
}

export const sessionMessagePreview = {
  key: 'kodeMessagePreview', stateVersion: 1,
  stateSchema: previewSchema.nullable(),
  init: () => null, apply: updatePreview,
  wire: { viewSchema: previewSchema.nullable(), view: state => state },
}

export function previewFromHistory(events) {
  return events.reduce(updatePreview, null)
}
