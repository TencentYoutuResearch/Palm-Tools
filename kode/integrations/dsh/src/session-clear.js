import { randomUUID } from 'node:crypto'
import { admitHostRequest } from './host-admission.js'

// This empty producer message replaces the model surface in one durable event.
// The transcript and panel projections consume that same event during replay.
export const isSessionClear = event => event?.type === 'user/message' && event.data?.source?.kind === 'kode-session-clear'

export async function clearConversation(agent, service) {
  if (typeof agent?.runMaintenance !== 'function') throw new Error('此会话执行器暂不支持原位清空。')
  return agent.runMaintenance(async () => {
    if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length || service.adapter.hasContinuation?.(agent.id))
      throw new Error('请等待当前任务和排队消息处理完成。')
    const session = agent.session
    await service.adapter.closeSession(agent.id)
    const nodes = session.surface.nodes
    const latest = session.seq ? session.eventAt(session.seq - 1) : undefined
    const boundary = isSessionClear(latest) ? latest : session.append('user/message', {
      id: randomUUID(), role: 'user', source: {kind:'kode-session-clear'}, content: [],
    }, nodes.length ? {surfaceOp:{op:'replace', startSeq:nodes[0], endSeq:nodes.at(-1)}, sourceEventSeqs:[...nodes]} : {surfaceOp:'append'})
    // Native Forge stores its own bindings. Use its normal session-local dismissal.
    const forge = agent.ctx.get?.('forgeSession')
    for (const review of forge?.changeRequests(session) ?? []) forge.dismiss(session,review.url)
    await agent.ctx.sessions.flush(session)
    await service.profiles.resetContext(agent.id,boundary.data.id)
    return {sessionId:agent.id}
  })
}

export function registerSessionClear(ctx, service) {
  return ctx.webServer.register({kind:'exact',path:'/api/kode/session-clear',handler:async(req,res,peer)=>{
    const reply = (status,value) => { res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}); res.end(JSON.stringify(value)) }
    const auth = admitHostRequest(ctx,req,peer)
    if (auth?.peer?.principal?.kind !== 'owner') return reply(auth?.rejection ?? 403,{error:'需要主机所有者权限。'})
    if (req.method !== 'POST') return reply(405,{error:'需要 POST 请求。'})
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415,{error:'需要 JSON 请求。'})
    let input
    try {
      let size=0
      const chunks=[]
      for await (const chunk of req) {
        const bytes=Buffer.from(chunk)
        if ((size+=bytes.length)>4096) return reply(413,{error:'请求过长。'})
        chunks.push(bytes)
      }
      input=JSON.parse(Buffer.concat(chunks))
    } catch { return reply(400,{error:'请求格式有误。'}) }
    if (typeof input?.sessionId!=='string' || !input.sessionId) return reply(400,{error:'需要会话 ID。'})
    const agent=ctx.agents.get(input.sessionId)
    if (!agent) return reply(404,{error:'请重新打开目标会话。'})
    try { return reply(200,await clearConversation(agent,service)) }
    catch(error){ return reply(409,{error:error.message}) }
  }})
}
