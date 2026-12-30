<script lang="ts">
  import { onMount } from 'svelte'
  import { invoke } from './host_bridge'
  import { currentLocale, t } from './i18n'
  import { holdOverlay } from './overlay_guard'
  import { appEvents, resolveAppEvents } from './app_events'
  import { selectTab } from './sessions'
  import Icon from './Icon.svelte'

  type Item = { legacy?:boolean; entity_key:string; title:string; excerpt:string; updated_at:number; kind:string; id:string; actions:string[]
    data:{bot?:string; category?:string; session_id?:number; review?:{options:string[];recommended_option:string}} }
  let {compact,discuss}:{compact:boolean;discuss:(quote:object)=>boolean}=$props()
  let open=$state(false), done=$state(false), busy=$state(false)
  let items=$state<Item[]>([]), count=$state(0), error=$state(''), draft=$state(''), quote=$state('')
  let undo=$state<Item|null>(null)
  let epoch=0
  const tr=(key:string)=>{void $currentLocale; return t('activity.'+key)}
  const local=$derived($appEvents.filter(e=>!items.some(r=>r.kind==='blocking'&&e.kind==='attention'&&Number(r.id)===e.sessionId)))
  const badge=$derived(count+local.filter(e=>e.status==='active').length)
  const rows=$derived([...items,...local.filter(e=>(e.status==='resolved')===done).map((e):Item=>({
    entity_key:'local:'+e.id,id:e.id,title:e.title,excerpt:e.detail||'',updated_at:e.updatedAt,
    kind:e.kind==='attention'?'attention':'local',data:{session_id:e.sessionId,bot:e.source},
    actions:e.kind==='attention'?[]:['complete']
  }))])
  $effect(()=>{if(open)return holdOverlay()})
  $effect(()=>{if(undo){const timer=setTimeout(()=>undo=null,4000);return ()=>clearTimeout(timer)}})
  // Older engines expose only the owner bot board. Never retry failed writes
  // through an alternate endpoint.
  async function legacyPage() {
    type Task = Item['data'] & {id:string; kind:string; status:string; updated:number; title:string; detail:string; payload?:{workspace_access?:unknown}}
    const {tasks}=await invoke<{tasks:Task[]}>('integration_action',{action:'bot_tasks'})
    return {summary:{action_count:tasks.filter(t=>t.status==='needs_user').length},
      items:tasks.filter(t=>done?['done','cancelled'].includes(t.status):t.status==='needs_user').map((task):Item=>{
        const kind=task.payload?.workspace_access?'workspace':task.kind
        const actions=kind==='proposal'?['approve','reject','draft_worktree','trust_category_l3','ignore_demote']
          :kind==='task'?['complete']:kind==='outbound'?['reject']:['approve','reject']
        return {legacy:true,entity_key:'task:'+task.id,id:task.id,kind,title:task.title,excerpt:task.detail,
          data:task,updated_at:task.updated,actions:done?[]:actions}
      })}
  }
  async function refresh(){
    const generation=++epoch
    try{
      const result=await invoke<{items:Item[];summary:{action_count:number}}>('integration_action',{action:'activity',payload:{status:done?'completed':'pending'}}).catch(e=>{
        if(/older than this app|unsupported integration action|404|405|501/i.test(String(e)))return legacyPage()
        throw e
      })
      if(generation===epoch){items=result.items;count=result.summary.action_count;error=''}
    }catch(e){if(open&&generation===epoch)error=String(e)}
  }
  onMount(()=>{void refresh();const timer=setInterval(()=>{if(!document.hidden)void refresh()},15000);return ()=>clearInterval(timer)})
  async function act(r:Item,action:string,choice?:string){
    if(busy)return
    busy=true;error=''
    try{
      if(r.kind==='local'){
        if(action==='complete')resolveAppEvents(e=>e.id===r.id)
        else appEvents.update(events=>events.map(e=>e.id===r.id?{...e,status:'active'}:e))
      }else if(r.legacy){
        const operation=r.kind==='proposal'?(action==='approve'?'approve_once':action==='reject'?'ignore_demote':action):action
        const payload=operation==='complete'?{action:'upsert',task:{id:r.id,status:'done'}}:{action:operation,id:r.id}
        await invoke('integration_action',{action:'bot_tasks',payload})
      }else await invoke('integration_action',{action:'activity_act',payload:{entity_key:r.entity_key,action,choice,expected_version:r.updated_at}})
      undo=!r.legacy&&action==='complete'&&r.kind!=='receipt'?r:null
      await refresh()
    }catch(e){error=String(e)}finally{busy=false}
  }
  function ask(r:Item){
    const text=[r.title,r.excerpt].filter(Boolean).join('\n')
    const author=r.data.bot||r.data.category||tr('title')
    if(discuss({text,author,itemRef:{entityKey:r.entity_key,title:r.title,excerpt:r.excerpt,categoryLabel:author,tone:tone(r)}}))open=false
    else quote=text
  }
  async function send(){
    busy=true
    try{
      await invoke('integration_action',{action:'activity_discuss',payload:{text:quote.split('\n').map(s=>'> '+s).join('\n')+'\n\n'+draft,client_msg_id:crypto.randomUUID()}})
      draft='';quote=''
    }catch(e){error=String(e)}finally{busy=false}
  }
  function tone(r:Item){return r.kind==='receipt'?'#ab8af3':['blocking','attention','request'].includes(r.kind)?'#edb439':['local','task','notice','watch'].includes(r.kind)?'#22bfa8':'#568bff'}
</script>
<svelte:window onkeydown={e=>{if(open&&e.key==='Escape')open=false}}/>
<button type="button" class="entry" class:compact title={tr('title')} onclick={()=>{open=!open;void refresh()}}>
  <Icon name="bell" size={16}/>{#if !compact}{tr('title')}{/if}{#if badge}<b>{badge}</b>{/if}
</button>
{#if open}
  <aside class:compact aria-label={tr('title')}>
    <header><strong>{tr('title')}</strong><button type="button" title={tr('close')} onclick={()=>open=false}>×</button></header>
    <nav>{#each [false,true] as tab}
      <button type="button" aria-pressed={done===tab} onclick={()=>{done=tab;items=[];void refresh()}}>{tab?tr('done'):tr('pending')+' '+badge}</button>
    {/each}</nav>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if quote}
      <blockquote>{quote}</blockquote><textarea bind:value={draft} aria-label={tr('discuss')}></textarea>
      <button type="button" onclick={()=>quote=''}>{tr('close')}</button>
      <button type="button" disabled={busy||!draft.trim()} onclick={send}>{tr('send')}</button>
    {:else}
      {#if undo}<button type="button" onclick={()=>undo&&act(undo,'reopen')}>{tr('undo')}</button>{/if}
      {#each rows as r (r.entity_key)}
        {@const sid=r.kind==='blocking'?Number(r.id):r.data.session_id}
        <article style:border-left-color={tone(r)}>
          <header><small style:color={tone(r)}>● {r.data.bot||r.data.category||tr('title')}</small><small>{r.updated_at?new Date(r.updated_at).toLocaleTimeString():''}</small></header>
          <strong>{r.title}</strong><p>{r.excerpt}</p>
          <footer>
            {#if sid}<button type="button" onclick={()=>{selectTab(sid);open=false}}>{tr('open')}</button>{/if}
            <button type="button" onclick={()=>ask(r)}>{tr('discuss')}</button>
            {#if !done}
              {#each r.actions.slice(0,2) as action}
                {#if action==='choose'}
                  {#each r.data.review?.options||[] as choice}
                    <button type="button" disabled={busy} onclick={()=>act(r,action,choice)}>{r.data.review?.recommended_option===choice?'★ ':''}{choice}</button>
                  {/each}
                {:else}
                  <button type="button" disabled={busy} onclick={()=>act(r,action)}>{tr(action==='send_outbound'?'send':action==='complete'&&r.kind==='receipt'?'endorse':action)}</button>
                {/if}
              {/each}
            {/if}
          </footer>
          <details><summary>···</summary><pre>{JSON.stringify(r.data,null,2)}</pre>
            {#each r.actions.slice(2) as action,i}
              <button type="button" disabled={busy} onclick={()=>act(r,action)}>{t('proposalInbox.'+['createDraft','trustCategory','dismissAndLowerTrust'][i])}</button>
            {/each}
          </details>
        </article>
      {:else}<p>{t('proposalInbox.empty')}</p>{/each}
    {/if}
  </aside>
{/if}
<style>
  button{display:inline-flex;gap:6px;align-items:center;padding:5px 9px;border:1px solid var(--bd-default, #414653);border-radius:7px;color:inherit;background:transparent;font:inherit;cursor:pointer}
  button:hover,button[aria-pressed=true]{background:color-mix(in srgb,currentColor 10%,transparent)}
  .entry{position:relative;margin:6px 10px;min-height:36px;color:var(--fg-primary,inherit);font-size:13px}
  .entry.compact{width:36px;margin:6px auto;justify-content:center}
  b{margin-left:auto;border-radius:12px;background:#edb439;color:#282114;padding:1px 5px;font-size:11px}
  .compact b{position:absolute;top:-3px;right:-5px}
  aside{position:fixed;inset:42px auto 0 calc(var(--rail-w,52px) + var(--sidebar-w,232px));z-index:120;width:min(450px,calc(100vw - var(--rail-w,52px) - var(--sidebar-w,232px)));background:var(--bg-sidebar,Canvas);color:var(--fg-primary,CanvasText);padding:16px;overflow:auto;box-shadow:0 0 16px #0003;font-size:13px}
  aside.compact{max-width:calc(100vw - 130px)}
  article{margin:12px 0;border:1px solid var(--bd-default, #414653);border-left:3px solid;border-radius:12px;padding:14px;overflow-wrap:anywhere;background:color-mix(in srgb,currentColor 4%,transparent)}
  header,footer,nav{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  header{justify-content:space-between;margin-bottom:10px}
  footer{justify-content:flex-end;font-size:12px}
  p{opacity:.8;display:-webkit-box;line-clamp:2;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  pre{white-space:pre-wrap}textarea{display:block;width:100%;min-height:90px}
</style>
