/** Compile a read-only native history window into released dsh Session events.
 * Source timestamps and tool lifecycles are retained; nothing is executed. */
import { restoredRelaySource } from './message-pages.js'
import { createHash } from 'node:crypto'
import { constants,zstdCompressSync,zstdDecompressSync } from 'node:zlib'

// Older Node releases silently return only the first frame of a session log.
export function assertHistoryReaderSupport() {
  const frame = zstdCompressSync(Buffer.from('x'))
  if (zstdDecompressSync(Buffer.concat([frame, frame])).toString() !== 'xx') {
    throw new Error('Reading session history requires multi-frame Zstandard support. Use the dsh Node runtime (24.22.3).')
  }
}

export function encodeHistoryArtifact(header,events) {
  const options={params:{[constants.ZSTD_c_checksumFlag]:1}}
  const frames=[zstdCompressSync(Buffer.from(JSON.stringify({delegationDepth:0,...header})+'\n'),options)]
  for(let index=0;index<events.length;index+=256)frames.push(zstdCompressSync(Buffer.from(events.slice(index,index+256).map(row=>JSON.stringify(row)).join('\n')+'\n'),options))
  return Buffer.concat(frames)
}

/** `firstTurn` numbers turns appended after an existing conversation's, so
 * their turn fields and derived message/call ids stay unique. */
export function buildHistorySeed(transcript, selection, { firstTurn = 1 } = {}) {
  const rows=transcript.timeline ?? transcript.messages ?? [], events=[]
  const stamp=row=>Number.isSafeInteger(row?.time)&&row.time>=0?row.time:undefined
  let time=rows.map(stamp).find(value=>value!==undefined) ?? 0, turn=firstTurn-1, step=0, open=false, stepOpen=false, output=false
  let content=[],contentAt,calls=[],pending=new Map(),waiting=[]
  const marked=rows.some(row=>row.kind==='turn_start')
  const push=(type,data,at=time,surface=false)=>{events.push({type,seq:events.length,time:at,data,...(surface?{surfaceOp:'append'}:{})})}
  const id=label=>`history-${createHash('sha256').update(`${turn}:${step}:${events.length}:${label}`).digest('hex').slice(0,24)}`
  const startStep=()=>{if(!stepOpen){step++;push('step/start',{turn,step});stepOpen=true}}
  const start=()=>{if(open)return;turn++;step=0;open=true;output=false;push('turn/start',{turn});push('request/header',{header:{config:selection},reason:turn===1?'initial':'resume'});startStep()}
  const flush=()=>{
    if(!content.length && !calls.length)return
    start();startStep()
    const advertised=calls.map(row=>({type:'tool-call',id:row.id,name:row.name,arguments:JSON.stringify(row.arguments??{})}))
    push('assistant/message',{turn,step,message:{id:id('assistant'),role:'assistant',source:{kind:'model',...selection},content:[...content,...advertised]},stream:[]},contentAt??stamp(calls[0])??time,true)
    for(const row of calls){push('tool/call',{turn,step,callId:row.id,name:row.name,arguments:JSON.stringify(row.arguments??{})},stamp(row)??time);pending.set(row.nativeId,row)}
    content=[];contentAt=undefined;calls=[]
  }
  const result=(call,text,isError=false)=>push('tool/result',{turn,step,message:{id:id('result'),role:'tool',source:{kind:'tool',callId:call.id},toolCallId:call.id,content:[{type:'text',text}],isError}},time,true)
  const closeStep=()=>{if(stepOpen){push('step/end',{turn,step});stepOpen=false}}
  const close=(reason='completed')=>{
    if(!open)return
    flush()
    for(const call of pending.values())result(call,'历史片段未记录该调用的最终结果。')
    pending.clear();closeStep();push('turn/end',{turn,reason:{kind:reason,...(reason==='aborted'?{reason:{kind:'user'}}:{})}});open=false
  }
  const user=row=>{start();startStep();push('user/message',{id:id('user'),role:'user',source:restoredRelaySource(row.text)??{kind:'user'},content:[{type:'text',text:row.text}]},stamp(row)??time,true)}
  for(const row of rows){
    const previousTime=time
    const at=stamp(row);if(at!==undefined)time=at
    if(row.kind==='turn_start'){
      close();start();for(const message of waiting)user(message);waiting=[];continue
    }
    if(row.kind==='turn_end'){close(row.reason==='aborted'?'aborted':'completed');continue}
    if(row.kind==='text' && row.text){
      if(row.role==='user'){
        if(!marked && open && output){const nextTime=time;time=previousTime;close();time=nextTime}
        if(!open && marked){waiting.push(row);continue}
        user(row)
      }else{
        start();for(const message of waiting)user(message);waiting=[];startStep();content.push({type:'text',text:row.text});contentAt=time;output=true
      }
      continue
    }
    if(row.kind==='tool_call' && row.call_id && row.name){
      start();for(const message of waiting)user(message);waiting=[];startStep();output=true
      calls.push({...row,nativeId:row.call_id,id:`history:${turn}:${row.call_id}`});continue
    }
    if(row.kind==='tool_result'){
      flush();const call=pending.get(row.call_id)
      if(!call)continue
      result(call,row.text??'',Boolean(row.is_error));pending.delete(row.call_id)
      if(!pending.size){closeStep();}
    }
  }
  if(waiting.length){start();for(const row of waiting)user(row)}
  close()
  return events
}

function matchesImportedRow(row, events, turn) {
  // The original bounded import may have synthesized a closing event mid-turn.
  // Reopen its suffix only when an imported message proves the exact overlap.
  if (row.kind === 'tool_result') {
    return events.some(event => event.type === 'tool/result' && event.time === row.time &&
      event.data.message?.toolCallId === `history:${turn}:${row.call_id}` &&
      event.data.message.content?.[0]?.text === (row.text ?? ''))
  }
  if (row.kind !== 'text') return false
  return events.some(event => {
    if (event.time !== row.time) return false
    const message = row.role === 'user' && event.type === 'user/message' ? event.data
      : row.role === 'agent' && event.type === 'assistant/message' ? event.data.message : undefined
    return message?.id?.startsWith('history-') && message.content?.some(part => part.type === 'text' && part.text === row.text)
  })
}

/**
 * Find the last stored conversational timestamp. Title changes, preference
 * changes and end-of-seed markers may be newer than the imported CLI turns.
 */
export function nativeDelta(timeline, events) {
  let boundary = -1, lastTurn = 0
  const conversation = new Set(['turn/end', 'user/message', 'assistant/message', 'tool/result'])
  for (const event of events) {
    if (conversation.has(event.type) && Number.isSafeInteger(event.time)) boundary = Math.max(boundary, event.time)
    if (Number.isSafeInteger(event.data?.turn)) lastTurn = Math.max(lastTurn, event.data.turn)
  }
  if (boundary < 0) return null
  const cut = timeline.findLastIndex(row => Number.isSafeInteger(row.time) && row.time <= boundary)
  if (cut < 0) return null
  let first = cut + 1
  // A CLI may record its turn end just after dsh closed the same turn.
  while (timeline[first]?.kind === 'turn_end') first++
  const start = timeline[first]
  if (start && !(start.kind === 'turn_start' || start.kind === 'text' && start.role === 'user')) {
    const closed = events.findLast(event => event.type === 'turn/end')
    const tailEnd = timeline.findIndex((row, index) => index >= first && (row.kind === 'turn_end' || row.kind === 'turn_start'))
    if (closed?.time !== timeline[cut].time || timeline[tailEnd]?.kind !== 'turn_end'
      || !matchesImportedRow(timeline[cut], events, lastTurn)) return null
  }
  let rows = timeline.slice(first)
  if (timeline.some(row => row.kind === 'turn_start')) {
    // Leave an in-flight turn for the next refresh rather than manufacturing
    // a completion in the persisted DSH history.
    rows = rows.slice(0, rows.findLastIndex(row => row.kind === 'turn_end') + 1)
  } else {
    const lastUser = rows.findLastIndex(row => row.kind === 'text' && row.role === 'user')
    if (lastUser >= 0 && !rows.slice(lastUser + 1).some(row => row.kind === 'text' && row.role === 'agent')) rows = rows.slice(0, lastUser)
    // Without markers a turn is over only when its answer is the last record.
    // A tool call or result after it means the CLI still works, possibly on a
    // turn it started by itself (a background task finished): hold it back.
    const last = rows.at(-1)
    if (last && !(last.kind === 'text' && last.role === 'agent')) {
      rows = rows.slice(0, Math.max(0, rows.findLastIndex(row => row.kind === 'text' && row.role === 'user')))
    }
  }
  return { rows, lastTurn }
}

/** Keep event identities and references while repairing older reused turn IDs. */
export function renumberNativeTurns(events) {
  let turn=0
  return events.map(event=>{
    if(event.type==='turn/start')turn++
    if(event.data && typeof event.data.turn==='number')return{...event,data:{...event.data,turn}}
    return event
  })
}
