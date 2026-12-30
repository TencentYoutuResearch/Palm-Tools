import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
const source=(await readFile(new URL('../packages/browser/page-source.js',import.meta.url),'utf8')).replace(/^export /gm,'')
const tick=()=>new Promise(resolve=>setImmediate(resolve))
test('an expired sidebar lease is recreated on reload instead of remaining in an unrecoverable error state',async()=>{
 const calls=[],streams=[],nodes=[];let alive=false
 const element=()=>{const value={style:{},events:{},setAttribute(){},append(){},remove(){},focus(){},getBoundingClientRect:()=>({x:0,y:0,left:0,top:0,width:800,height:900}),addEventListener(name,fn){this.events[name]=fn}};nodes.push(value);return value}
 const host=element(),scope=vm.createContext({crypto:{randomUUID},AbortSignal,URL,document:{getElementById:()=>host,createElement:element},ResizeObserver:class{observe(){}disconnect(){}},EventSource:class{constructor(url){this.url=url;streams.push(this)}close(){}},setInterval:()=>0,clearInterval(){},setTimeout,clearTimeout,requestAnimationFrame:()=>0,cancelAnimationFrame(){},fetch:async(_url,request)=>{
  const input=JSON.parse(request.body);calls.push(input)
  if(input.action==='create'){alive=true;return{ok:true,status:200,json:async()=>({id:input.id,url:input.url,title:'Page',loading:false})}}
  if(input.action==='close'){alive=false;return{ok:true,status:200,json:async()=>({})}}
  return alive?{ok:true,status:200,json:async()=>({})}:{ok:false,status:404,json:async()=>({code:'BROWSER_TAB_GONE',error:'Browser tab expired'})}
 }})
 vm.runInContext(source,scope)
 const page=scope.createBrowserPage({persist(){},openRequested(){}});page.presentation.mount('viewport');page.frame.loadUrl({kind:'https',url:'https://example.com/',title:'Example'});await tick();await tick()
 assert.equal(calls.filter(c=>c.action==='create').length,1)
 alive=false;page.frame.reload();await tick();await tick();await tick()
 assert.equal(calls.filter(c=>c.action==='create').length,2)
 assert.equal(page.frame.getSnapshot().error,undefined);assert.equal(page.frame.getSnapshot().target.url,'https://example.com/')
 assert.ok(!calls.some(c=>['text','key','pointer'].includes(c.action)),'recovery must not replay user input')
 await page.frame.dispose()
})

test('pointer bursts retain the latest position and wheel distance without delaying click and key order',async()=>{
 const calls=[],nodes=[];let releaseMove,raf
 const element=()=>{const value={style:{},events:{},setAttribute(){},append(){},remove(){},focus(){},getBoundingClientRect:()=>({left:0,top:0,width:800,height:900}),addEventListener(name,fn){this.events[name]=fn}};nodes.push(value);return value}
 const host=element(),scope=vm.createContext({crypto:{randomUUID},AbortSignal,URL,document:{getElementById:()=>host,createElement:element},ResizeObserver:class{observe(){}disconnect(){}},EventSource:class{close(){}},setInterval:()=>0,clearInterval(){},setTimeout,clearTimeout,requestAnimationFrame:fn=>{raf=fn;return 1},cancelAnimationFrame(){raf=undefined},fetch:async(_url,request)=>{
  const input=JSON.parse(request.body);calls.push(input)
  if(input.type==='mouseMoved'&&!releaseMove)await new Promise(resolve=>{releaseMove=resolve})
  return{ok:true,status:200,json:async()=>({id:input.id,url:'https://example.com/',loading:false})}
 }})
 vm.runInContext(source,scope)
 const page=scope.createBrowserPage({persist(){},openRequested(){}});page.presentation.mount('viewport');page.frame.loadUrl({kind:'https',url:'https://example.com/'});await tick();await tick()
 const surface=nodes.find(node=>node.events.pointerdown)
 const event=x=>({pointerId:1,pointerType:'mouse',clientX:x,clientY:90,button:0,buttons:0,detail:1,preventDefault(){}})
 surface.events.pointermove(event(1));raf();await tick()
 for(let x=2;x<=80;x++){surface.events.pointermove(event(x));raf()}
 for(let n=0;n<30;n++)surface.events.wheel({...event(80),deltaX:0,deltaY:10})
 surface.events.pointerdown({...event(80),buttons:1});surface.events.pointerup(event(80))
 const keyEvent={key:'a',code:'KeyA',keyCode:65,preventDefault(){},stopPropagation(){}}
 surface.events.keydown({...keyEvent,type:'keydown'});surface.events.keyup({...keyEvent,type:'keyup'})
 releaseMove();for(let i=0;i<12;i++)await tick()
 const sent=calls.filter(c=>c.action==='pointer')
 assert.equal(sent.filter(c=>c.type==='mouseMoved').length,2,'stale hover positions must not accumulate behind an in-flight request')
 assert.equal(sent.filter(c=>c.type==='mouseMoved').at(-1).x,80)
 assert.equal(sent.filter(c=>c.type==='mouseWheel').reduce((sum,c)=>sum+c.deltaY,0),300)
 assert.deepEqual(sent.slice(-2).map(c=>c.type),['mousePressed','mouseReleased'])
 assert.ok(sent.length<=5,`expected bounded pointer traffic, got ${sent.length}`)
 assert.deepEqual(calls.filter(c=>['pointer','key'].includes(c.action)).slice(-4).map(c=>c.type),['mousePressed','mouseReleased','keyDown','keyUp'])
 await page.frame.dispose()
})

test('Electron sidebar mounts native pages, enables restricted agent IPC, propagates navState, and releases views', async () => {
  const calls = [], state = new Set()
  const rect = { left: 12, top: 30, width: 440, height: 620 }
  const documentListeners = new Map()
  let mutationOptions
  const host = {
    isConnected: true,
    getBoundingClientRect: () => rect,
    contains: node => node === host,
  }
  const callbacks = []
  const desktop = {
    async request(action, data) {
      calls.push({ action, ...data })
      if (action === 'agent') return { ok: true, echoed: data.kind }
      return {
        id: data.id,
        url: data.url ?? 'https://example.com/',
        title: 'Example',
        loading: false,
        navState: { statusCode: 200, initialUrl: 'https://example.com/', finalUrl: 'https://example.com/', redirectChain: [], domReady: true, settled: true, authSignal: null },
      }
    },
    onState(fn) { state.add(fn); return () => state.delete(fn) },
  }
  class ResizeObserver { constructor(fn) { this.fn = fn } observe() {} disconnect() {} }
  class IntersectionObserver { constructor(fn) { this.fn = fn } observe() {} disconnect() {} }
  class MutationObserver { constructor(fn) { this.fn = fn } observe(_target, options) { mutationOptions = options } disconnect() {} }
  const scope = vm.createContext({
    crypto, URL, Promise, console, kodeDesktop: { browser: desktop },
    fetch() { throw Error('native browser must not start the screenshot transport') },
    EventSource: class { constructor() { throw Error('native browser must not open SSE') } },
    document: {
      getElementById: () => host,
      elementFromPoint: () => host,
      body: {},
      hidden: false,
      addEventListener(name, fn, capture) { documentListeners.set(name, { fn, capture }) },
      removeEventListener(name) { documentListeners.delete(name) },
    },
    window: { addEventListener() {}, removeEventListener() {} },
    getComputedStyle: () => ({ visibility: 'visible' }),
    ResizeObserver, IntersectionObserver, MutationObserver,
    requestAnimationFrame: fn => (callbacks.push(fn), callbacks.length),
    cancelAnimationFrame() {},
  })
  vm.runInContext(source, scope)
  const page = scope.createBrowserPage({ persist() {}, openRequested() {} })
  assert.equal(page.frame.agentReady, false, 'agentReady must be false before mount and creation')
  assert.throws(() => page.frame.agent('page', {}), /侧栏浏览器页面当前不可用/)

  const detach = page.presentation.mount('viewport')
  page.frame.loadUrl({ kind: 'https', url: 'https://example.com/' })
  await tick(); await tick()
  callbacks.splice(0).forEach(fn => fn())
  assert.equal(calls.filter(call => call.action === 'create').length, 1)
  assert.ok(calls.some(call => call.action === 'bounds' && call.rect.width === 440))
  assert.ok(mutationOptions.attributeFilter.includes('data-sidebar-right-open'))

  // The right Sidebar opens through a CSS transform. The native page must
  // follow after the slide settles, not stay at its opening rect or stay hidden.
  rect.left = 30
  rect.width = 540
  assert.equal(documentListeners.get('transitionend')?.capture, true)
  documentListeners.get('transitionend').fn()
  callbacks.splice(0).forEach(fn => fn())
  await tick()
  const settled = calls.filter(call => call.action === 'bounds').at(-1).rect
  assert.equal(settled.x, 30)
  assert.equal(settled.y, 30)
  assert.equal(settled.width, 540)
  assert.equal(settled.height, 620)

  // Native Electron page now exposes restricted agent IPC and navState
  assert.equal(page.frame.agentReady, true)
  assert.equal(page.frame.getSnapshot().navState.settled, true)
  const agentReply = await page.frame.agent('page', { input: { action: 'scroll', direction: 'down', expected: { url: 'https://example.com/' } } })
  assert.deepEqual(agentReply, { ok: true, echoed: 'page' })
  assert.equal(calls.at(-1).action, 'agent')
  assert.equal(calls.at(-1).kind, 'page')

  detach()
  assert.equal(page.frame.agentReady, false, 'agentReady must become false once detached')
  await page.frame.dispose()
  assert.equal(page.frame.agentReady, false)
  assert.ok(calls.some(call => call.action === 'hide'))
  assert.ok(calls.some(call => call.action === 'close'))
  assert.equal(state.size, 0)
  assert.equal(documentListeners.size, 0)
})


test('the session-bound browser factory passes the session ID to native create IPC', async t => {
  const { createBrowserPageFactory } = await import('../packages/browser/page-source.js')
  const calls = []
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'kodeDesktop')
  Object.defineProperty(globalThis, 'kodeDesktop', { configurable: true, value: { browser: {
    onState: () => () => {},
    async request(action, data) { calls.push({ action, ...data }) },
  } } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'kodeDesktop', previous)
    else delete globalThis.kodeDesktop
  })
  const factory = createBrowserPageFactory((sessionId, options, page) => page)
  const page = factory('session-owner')({ persist() {} })
  const url = 'https://example.com/'
  page.frame.loadUrl({ url })
  await tick()
  assert.equal(calls[0]?.action, 'create')
  assert.equal(calls[0]?.sessionId, 'session-owner')
  assert.equal(calls[0]?.url, url)
})
