import * as session from '@deepseek-ai/dsh-session'

// Alpha.3 exports the store from dsh-session. Alpha.4 mounts it separately.
export const legacySessionStore = typeof session.SessionStore === 'function'
const store = legacySessionStore ? session : await import('@deepseek-ai/dsh-session-store')

export const { appendPluginRecord, foldSurface, validateSessionLog } = store
