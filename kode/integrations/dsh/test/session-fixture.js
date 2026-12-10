import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

export function createTestSession(id, seed, header, inheritedEventCount = 0) {
  const resolvedHeader = header ? { ...header, id: header.id ?? id } : buildSessionHeader(id)
  const log = checkSessionLog(id, resolvedHeader, seed, inheritedEventCount, 'snapshot')
  return Session.fromData(new ArraySessionData(log), { mode: 'create' })
}

export function prepareTestSession(sessions, id, { meta, seed, inheritedEventCount = 0, mode = 'create' } = {}) {
  const header = buildSessionHeader(id, meta)
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  return sessions.prepare(new ArraySessionData(log), { mode })
}
