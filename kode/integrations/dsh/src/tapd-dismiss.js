import { isTapdDismissed, tapdKey } from './tapd-activity.js'

export function tapdDismissHandler({ sessions, stateOf, admit, append }) {
  return async (req, res, peer) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if ((peer ?? admit(req)?.peer)?.principal?.kind !== 'owner') return send(403, { error: '需要主机所有者权限。' })
    if (req.method !== 'POST') return send(405, { error: '需要 POST 请求。' })
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return send(415, { error: '需要 JSON 请求。' })
    let input
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > 8192) return send(413, { error: '请求过长。' })
        chunks.push(bytes)
      }
      input = JSON.parse(Buffer.concat(chunks))
    } catch { return send(400, { error: '请求格式有误。' }) }
    const { sessionId, url } = input ?? {}
    const key = typeof url === 'string' && url.length <= 2048 && tapdKey(url)
    if (!key || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return send(400, { error: '会话或链接无效。' })
    const session = sessions.get(sessionId)
    if (!session) return send(404, { error: '请重新打开目标会话。' })
    try {
      const state = stateOf(session)
      if (!isTapdDismissed(state?.dismissed, url)) {
        const row = state?.links.find(item => tapdKey(item.url) === key)
        if (!row) return send(404, { error: '此会话中没有该单据。' })
        append(session, 'plugin:kode/tapd-dismiss', { url: row.url })
      }
      await sessions.flush(session)
      return send(200, { removed: true })
    } catch { return send(503, { error: '暂时无法保存移除结果，请重试。' }) }
  }
}
