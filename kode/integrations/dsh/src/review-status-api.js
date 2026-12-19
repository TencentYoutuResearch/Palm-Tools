/** Resolve pinned review links with the viewing Host's existing provider access. */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { effectiveCliPath } from './agent-defaults.js'
import { admitHostRequest } from './host-admission.js'
import { RpcProcess } from './rpc-process.js'

const exec = promisify(execFile)
const project = '[A-Za-z0-9_-][A-Za-z0-9_.-]*'
const github = new RegExp('^https://github\\.com/('+project+'/'+project+')/pull/([1-9]\\d{0,9})$')
const gongfeng = new RegExp('^https?://git\\.woa\\.com/('+project+'(?:/'+project+')+?)/(?:-/)?merge_requests/([1-9]\\d{0,9})$')

async function githubToken(path) {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const env = { ...process.env, PATH: path }
  try {
    const token = (await exec('gh', ['auth', 'token', '--hostname', 'github.com'], { env, timeout: 3000 })).stdout.trim()
    if (token) return token
  } catch {}
  // git credential fill reads the request on stdin. Never pass credentials through argv or the renderer.
  return new Promise(resolve => {
    const child = spawn('git',['-c','credential.interactive=false','credential','fill'],{
      env:{...env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',GIT_ASKPASS:'/usr/bin/false'},
      stdio:['pipe','pipe','ignore'],timeout:3000,
    })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.on('error', () => resolve(undefined))
    child.stdin.on('error', () => {})
    child.on('close', code => resolve(code === 0 ? /^password=(.+)$/m.exec(output)?.[1] : undefined))
    child.stdin.end('protocol=https\nhost=github.com\n\n')
  })
}

async function readGithub(githubRefs, statuses, path) {
  if (!githubRefs.length) return
  const token = await githubToken(path)
  await Promise.allSettled(githubRefs.map(async ([url, repo, number]) => {
    const res = await fetch('https://api.github.com/repos/'+repo+'/pulls/'+number,{
      headers:token ? {Authorization:'Bearer '+token} : {}, redirect:'error',signal:AbortSignal.timeout(8000),
    })
    if (!res.ok) return
    const row = await res.json()
    if (String(row.number) !== number) return
    if (row.merged_at) statuses[url]='merged'
    else if (row.state === 'closed') statuses[url]='closed'
    else if (row.state === 'open') statuses[url]=row.draft ? 'draft' : 'open'
  }))
}

const lastWarning = new Map()
function warnGongfeng(reason) {
  const now = Date.now()
  if (now - (lastWarning.get(reason) ?? -Infinity) < 60000) return
  lastWarning.set(reason, now)
  // RPC errors, tool payloads and child stderr may contain credentials.
  console.warn(`[kode.review-status] Gongfeng: ${reason}`)
}

function rpcFailure(error, phase) {
  if (error?.code === 'ENOENT') return 'Codex executable unavailable'
  if (error?.name === 'TimeoutError' || error?.message?.startsWith('Agent RPC timed out')) return 'Codex request timed out'
  if (error?.rpcRejected && /unknown MCP server/i.test(error.message)) return 'MCP server unavailable in Codex'
  if (error?.rpcRejected && /unauthoriz|not logged in|authentication|401|403/i.test(error.message)) return 'MCP authentication or access denied'
  return phase
}

async function queryGongfeng(mrRefs, statuses, { home, codexHome = join(home, '.codex'), mcpServers, path, signal }) {
  // A transient read-only MCP client; no model turn or durable conversation.
  let rpc
  try {
    signal.throwIfAborted()
    rpc = new RpcProcess({ executable: 'codex', env: { CODEX_HOME: codexHome, PATH: path } }, home)
    const request = { signal, timeoutMs: 8000 }
    await rpc.request('initialize',{clientInfo:{name:'kode-review',version:'1'},capabilities:{experimentalApi:true}}, request)
    rpc.notify('initialized',{})
    const {thread} = await rpc.request('thread/start',{cwd:home,ephemeral:true,approvalPolicy:'never',sandbox:'read-only', ...(mcpServers ? { config: { mcp_servers: mcpServers } } : {})}, request)
    const results = await Promise.allSettled(mrRefs.map(async ([url,repo,iid]) => {
      const result = await rpc.request('mcpServer/tool/call',{threadId:thread.id,server:'gongfeng',tool:'search_merge_request',
        arguments:{project_id:repo,iid:Number(iid),per_page:1}}, request)
      if (result.isError) return 'search_merge_request returned an MCP error'
      const payload = result.structuredContent ?? JSON.parse(result.content.find(b=>b.type==='text').text)
      const rows = Array.isArray(payload) ? payload : payload?.result ?? payload?.data
      if (!Array.isArray(rows)) return 'search_merge_request returned an unexpected response'
      const row = rows.find(r=>String(r?.iid)===iid)
      if (row?.state==='merged' || row?.state==='closed') statuses[url]=row.state
      else if (['open','opened','reopened'].includes(row?.state)) statuses[url]=row.draft || row.work_in_progress ? 'draft' : 'open'
    }))
    return mrRefs.filter((_, i) => {
      const result = results[i]
      const reason = result.status === 'rejected' ? rpcFailure(result.reason, 'search_merge_request failed') : result.value
      if (reason) warnGongfeng(reason)
      return Boolean(reason)
    })
  } catch (error) {
    warnGongfeng(rpcFailure(error, 'could not start Codex app-server'))
    return mrRefs
  } finally { await rpc?.close() }
}

async function readGongfeng(mrRefs, statuses, { home, path, hub }) {
  if (!mrRefs.length) return
  const signal = AbortSignal.timeout(25000)
  if (hub) {
    try {
      for await (const mcpServers of hub.reviewCodexServers({ signal })) {
        mrRefs = await queryGongfeng(mrRefs, statuses, { home, mcpServers, path, signal })
        if (!mrRefs.length) return
      }
    } catch (error) {
      warnGongfeng(rpcFailure(error, 'could not resolve authorized Gongfeng servers'))
    }
  }
  if (!signal.aborted) await queryGongfeng(mrRefs, statuses, { home, codexHome: join(home, '.codex'), path, signal })
}

export async function lookupReviews(urls, { home = homedir(), hub } = {}) {
  const statuses = {}, githubRefs = [], mrRefs = []
  for (const url of urls) {
    const pr = github.exec(url), mr = gongfeng.exec(url)
    if (pr) githubRefs.push(pr)
    if (mr) mrRefs.push(mr)
  }
  const path = effectiveCliPath(undefined, { home })
  await Promise.allSettled([readGithub(githubRefs, statuses, path), readGongfeng(mrRefs, statuses, { home, hub, path })])
  return statuses
}

export function registerReviewStatusApi(ctx, { lookup = lookupReviews, ...options } = {}) {
  const cache = new Map()
  return ctx.webServer.register({kind:'exact',path:'/api/kode/review-status',handler:async(req,res,peer)=>{
    const admission=admitHostRequest(ctx,req,peer)
    const send=(code,data)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data))}
    if ('rejection' in admission || admission.peer.principal.kind!=='owner') return send(403,{})
    if (req.method!=='GET') return send(405,{})
    const urls=[...new Set(new URL(req.url,'http://localhost').searchParams.getAll('url'))]
    if (urls.length>20 || urls.some(u=>u.length>1024 || !(github.test(u)||gongfeng.test(u)))) return send(400,{})
    const now=Date.now()
    const stale=urls.filter(u=>!cache.has(u)||cache.get(u).until<=now)
    if (stale.length) {
      const batch=Promise.resolve().then(() => lookup(stale, options)).catch(() => ({}))
      for (const u of stale) {
        const entry={until:Infinity}
        entry.result=batch.then(rows=>{
          if(rows[u]) entry.status=rows[u]
          entry.until=Date.now()+(rows[u]==='merged'?86400000:rows[u]?60000:15000)
          return entry.status
        })
        entry.status=cache.get(u)?.status
        cache.delete(u);cache.set(u,entry)
      }
    }
    const result=Object.fromEntries(await Promise.all(urls.map(async u=>[u,await cache.get(u).result])))
    if(cache.size>512) for(const [u,e] of cache){if(e.until!==Infinity) cache.delete(u);if(cache.size<=512)break}
    send(200,result)
  }})
}
