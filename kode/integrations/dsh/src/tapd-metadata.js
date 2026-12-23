import { homedir } from 'node:os'
import { join } from 'node:path'
import { addAbortListener } from 'node:events'
import { effectiveCliPath } from './agent-defaults.js'
import { RpcProcess } from './rpc-process.js'
import { canonicalTapdId, tapdReference, tapdRows } from './tapd-activity.js'

const server = 'tapd_taihu'
const defaultServers = { [server]: { url: 'https://mcpgw.knot.woa.com/tapd/', http_headers: {} } }
export const metadataKey = ({ workspace, type, id }) => [workspace, type, id].join('/')

export function tapdQuery(workspace, type, ids) {
  return {
    tool_name: type === 'story' ? 'stories_get' : type === 'bug' ? 'bugs_get' : 'tasks_get',
    tool_args: {
      workspace_id: workspace, id: ids.join('|'),
      fields: type === 'story' ? 'id,name,status,v_status' : type === 'bug' ? 'id,title,status' : 'id,name,status',
      ...(type === 'story' && { with_v_status: '1' }),
      limit: ids.length,
    },
  }
}

export function matchTapdId(rows, id, workspace) {
  if (!workspace) return rows.get(id)
  const target = canonicalTapdId(workspace, id)
  if (!target) return undefined
  const matches = []
  for (const [candidate, value] of rows) {
    if (canonicalTapdId(workspace, candidate) === target) matches.push(value)
  }
  return matches.length === 1 ? matches[0] : undefined
}

async function withDeadline(signal, run) {
  signal.throwIfAborted()
  let listener
  try {
    const aborted = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason))
    })
    return await Promise.race([aborted, Promise.resolve().then(run)])
  } finally {
    listener?.[Symbol.dispose]()
  }
}

async function withCodex(servers, signal, run, home = homedir()) {
  signal.throwIfAborted()
  const env = Object.fromEntries(Object.keys(process.env).filter(key => key.startsWith('KODE_')).map(key => [key, undefined]))
  const rpc = new RpcProcess({ executable: 'codex', env: {
    ...env, CODEX_HOME: join(home, '.codex'), PATH: effectiveCliPath(undefined, { home }),
  } }, home)
  const options = { signal, timeoutMs: 8000 }
  try {
    await rpc.request('initialize', { clientInfo: { name: 'kode-tapd', version: '1' }, capabilities: { experimentalApi: true } }, options)
    rpc.notify('initialized', {})
    const { thread } = await rpc.request('thread/start', {
      cwd: home, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', config: { mcp_servers: servers },
    }, options)
    return await run(args => rpc.request('mcpServer/tool/call', {
      threadId: thread.id, server, tool: 'proxy_execute_tool', arguments: args,
    }, options))
  } finally {
    await rpc.close()
  }
}

export function createTapdQueryClient({ tapd, hub, codex = withCodex, timeoutMs = 25000, directTimeoutMs = 10000 } = {}) {
  return async (args, parentSignal) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
    if (typeof tapd?.executeTool === 'function') {
      const direct = AbortSignal.any([signal, AbortSignal.timeout(directTimeoutMs)])
      try {
        if (!tapd.status || (await withDeadline(direct, () => tapd.status())).ready) {
          const result = await withDeadline(direct, () => tapd.executeTool(args, direct))
          if (!result?.isError) return result
        }
      } catch {
        signal.throwIfAborted()
      }
    }
    if (!codex) throw new Error('TAPD unavailable')
    try {
      for await (const servers of hub?.reviewCodexServers({ server, signal }) ?? []) {
        try {
          const result = await codex(servers, signal, call => call(args))
          if ([...tapdRows(result)].length) return result
        } catch { signal.throwIfAborted() }
      }
    } catch { signal.throwIfAborted() }
    return codex(defaultServers, signal, call => call(args))
  }
}

export function metadataHandler({ sessions, stateOf, admit, lookup, now = Date.now }) {
  const cache = new Map()
  const inflight = new Map()
  return async (req, res, peer) => {
    const send = (status, rows = []) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ rows }))
    }
    if ((peer ?? admit(req)?.peer)?.principal?.kind !== 'owner') return send(403)
    if (req.method !== 'GET') return send(405)
    const params = new URL(req.url, 'http://localhost').searchParams
    const sessionId = params.get('sessionId')
    if (!sessionId || sessionId.length > 512) return send(400)
    const session = sessions.get(sessionId)
    if (!session) return send(404)
    const refs = (stateOf(session)?.links ?? []).flatMap(({ url }) => {
      const ref = tapdReference(url)
      return ref ? [{ ...ref, url }] : []
    })
    const refresh = params.get('refresh') === '1'
    const unique = new Map(refs.map(ref => [metadataKey(ref), ref]))
    const stale = [...unique].filter(([key]) => !inflight.has(key) && (refresh || !(cache.get(key)?.until > now())))
    if (stale.length) {
      const batch = Promise.resolve().then(() => lookup(stale.map(([, ref]) => ref), { refresh })).catch(() => ({}))
      for (const [key] of stale) {
        const job = batch.then(rows => {
          const value = rows[key]
          cache.delete(key)
          cache.set(key, { value, until: now() + (value ? 120000 : 15000) })
          if (cache.size > 512) cache.delete(cache.keys().next().value)
          return value
        }).finally(() => inflight.delete(key))
        inflight.set(key, job)
      }
    }
    const rows = await Promise.all(refs.map(async ref => {
      const key = metadataKey(ref)
      const metadata = await (inflight.get(key) ?? cache.get(key)?.value)
      return metadata && { url: ref.url, ...metadata }
    }))
    send(200, rows.filter(Boolean))
  }
}
