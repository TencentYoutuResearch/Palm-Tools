import { runInNewContext } from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'
import { SidebarBrowserHost, browserUrl, viewportSize, viewportPixelRatio, screencastOptions, registerBrowserApi } from '../src/browser-host.js'

test('sidebar accepts web URLs without credential leaks and bounds the rendering viewport', () => {
  assert.equal(browserUrl('https://git.woa.com/a'), 'https://git.woa.com/a')
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:secret@example.com']) assert.throws(() => browserUrl(url))
  assert.deepEqual(viewportSize(-2, 80000), { width: 320, height: 2160 })
})
test('browser API denies nonowners before launching or dispatching any browser action', async () => {
  let handler
  const dispose = registerBrowserApi({ webServer: { register(value) { handler = value.handler; return () => {} } }, connection: { admit: () => ({ peer: { principal: { kind: 'agent' } } }) } })
  let status, body
  await handler({ method: 'POST', headers: { 'content-type': 'application/json' } }, { writeHead(value) { status = value }, end(value) { body = JSON.parse(value) } })
  assert.equal(status, 403); assert.equal(body.error, '需要主机所有者权限。'); await dispose()
})
test('browser follows blank popup targets using their announced URL and releases closed targets', async () => {
  const host = new SidebarBrowserHost(), events = [], calls = []
  host.rpc = { call: async (...args) => { calls.push(args); return {} }, socket: { close() {} } }
  host.pages.set('parent', { id: 'parent', targetId: 'parent-target', popupUrl: 'https://git.woa.com/mr/1', listeners: new Set([event => events.push(event)]) })
  await host.event({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'popup-target', openerId: 'parent-target', url: 'about:blank' } } })
  assert.deepEqual(events[0], { type: 'open', url: 'https://git.woa.com/mr/1' })
  assert.equal(calls[0][0], 'Target.closeTarget')
  await host.remove('parent'); assert.equal(host.pages.size, 0); assert.equal(events[1].type, 'closed')
  await host.close()
})
test('browser create failures release their target and concurrent retries share the same job', async () => {
  const host = new SidebarBrowserHost(), calls = []
  host.launch = async () => ({ call: async (method, args) => {
    calls.push([method, args]); if (method === 'Target.createTarget') return { targetId: 't' }
    if (method === 'Target.attachToTarget') return { sessionId: 's' }
    if (method === 'Page.navigate') return { errorText: 'net::ERR_NAME_NOT_RESOLVED' }
    return {}
  } })
  const input = { id: '0123456789abcdef', url: 'https://example.invalid' }
  const first = host.create(input), second = host.create(input)
  assert.equal(first, second); await assert.rejects(first, /无法打开此网页/)
  assert.equal(host.pages.size, 0); assert.equal(host.creating.size, 0)
  assert.equal(calls.filter(([method]) => method === 'Target.closeTarget').length, 1)
  await host.close()
})

test('an unresponsive browser allocator is recovered once without restarting the Host',async()=>{
 const host=new SidebarBrowserHost(),events=[],calls=[]
 const dead={call:async()=>{throw new Error('浏览器响应超时：Target.createTarget')},socket:{close(){calls.push('close old socket')}}}
 const next={call:async(method)=>{calls.push(method);if(method==='Target.createTarget')return{targetId:'new'};if(method==='Target.attachToTarget')return{sessionId:'new-session'};return{}},socket:{close(){}}}
 host.rpc=dead
 host.pages.set('stale',{id:'stale',listeners:new Set([e=>events.push(e)])})
 let launches=0;host.launch=async()=>{host.rpc=++launches===1?dead:next;return host.rpc}
 try {
  const result=await host.create({id:'recovery-test-1234',url:'https://example.com'})
  assert.equal(result.id,'recovery-test-1234');assert.equal(launches,2)
  assert.equal(host.pages.has('stale'),false);assert.equal(events[0].type,'closed')
  assert.ok(calls.includes('close old socket'))
 }finally{await host.close()}
})

test('missing browser pages have a structured recoverable error and input focuses its own target',async()=>{
 const host=new SidebarBrowserHost(),calls=[]
 host.rpc={call:async(method,params)=>{calls.push([method,params]);return{}},socket:{close(){}}}
 try{
  await assert.rejects(host.action({id:'missing',action:'reload'}),error=>error.code==='BROWSER_TAB_GONE')
  host.pages.set('p',{id:'p',targetId:'target',sessionId:'s',size:{width:800,height:600},listeners:new Set(),state:{url:'https://old.example/'}})
  await host.action({id:'p',action:'text',text:'hello'})
  assert.ok(calls.findIndex(c=>c[0]==='Page.bringToFront')<calls.findIndex(c=>c[0]==='Input.insertText'));assert.ok(calls.some(c=>c[0]==='Emulation.setDeviceMetricsOverride'))
  await host.action({id:'p',action:'navigate',url:'https://new.example/'})
  assert.equal(host.pages.get('p').state.url,'https://new.example/')
 }finally{await host.close()}
})

test('frame coalescing retains the final visual update instead of dropping it',async()=>{
 const host=new SidebarBrowserHost(),frames=[],page={id:'p',targetId:'t',listeners:new Set([frame=>frames.push(frame.data)])};host.pages.set('p',page)
 try{host.queueFrame(page,{type:'frame',data:'one'});host.queueFrame(page,{type:'frame',data:'two'});host.queueFrame(page,{type:'frame',data:'three'});await new Promise(resolve=>setTimeout(resolve,90));assert.deepEqual(frames,['one','three'])}finally{await host.close()}
})

test('disconnecting a view after browser recovery never calls through a cleared RPC owner',async()=>{
 const host=new SidebarBrowserHost(),calls=[],page={id:'lease',sessionId:'old-session',size:{width:800,height:600},listeners:new Set(),state:{url:'https://example.com/'}}
 host.pages.set(page.id,page);host.rpc={call:async(method)=>{calls.push(method);return{data:'frame'}},socket:{close(){}}}
 const release=await host.subscribe(page.id,()=>{})
 host.rpc=undefined;assert.doesNotThrow(()=>release());assert.ok(calls.includes('Page.stopScreencast'))
 await host.close()
})

test('Retina backing frames keep CSS viewport dimensions and lossless detail', async () => {
  const size=viewportSize(576,644),pixelRatio=viewportPixelRatio(2,size)
  assert.equal(pixelRatio,2)
  assert.deepEqual(screencastOptions({size,pixelRatio}),{format:'png',maxWidth:1152,maxHeight:1288,everyNthFrame:1})
  assert.equal(viewportPixelRatio(100,size),2)
  const large=viewportSize(3840,2160),bounded=viewportPixelRatio(2,large)
  assert.ok(large.width*large.height*bounded**2<=8388609)
  const host=new SidebarBrowserHost(),calls=[]
  host.rpc={call:async(method,params)=>{calls.push({method,params});return{}}}
  host.pages.set('density-page',{id:'density-page',size,listeners:new Set([()=>{}]),sessionId:'density-session'})
  try {
    await host.action({action:'resize',id:'density-page',...size,pixelRatio:2})
    const metrics=calls.find(c=>c.method==='Emulation.setDeviceMetricsOverride').params
    assert.equal(metrics.width,576);assert.equal(metrics.height,644);assert.equal(metrics.deviceScaleFactor,2)
    assert.equal(calls.find(c=>c.method==='Page.startScreencast').params.maxWidth,1152)
  }finally{clearInterval(host.sweep)}
})

test('Retina captures coalesce dirty frames without concurrent screenshots and retain the last update', async () => {
  const host=new SidebarBrowserHost(), frames=[],pending=[]
  const page={id:'retina',sessionId:'s',pixelRatio:2,size:{width:576,height:644},listeners:new Set([frame=>frames.push(frame)])}
  host.pages.set(page.id,page)
  host.rpc={call:async(method,params)=>method==='Page.captureScreenshot'?new Promise(resolve=>pending.push({resolve,params})): {},socket:{close(){}}}
  try {
    host.queueCapture(page)
    await new Promise(resolve=>setTimeout(resolve,15))
    host.queueCapture(page);host.queueCapture(page)
    assert.equal(pending.length,1)
    assert.deepEqual(pending[0].params.clip,{x:0,y:0,width:576,height:644,scale:1})
    pending[0].resolve({data:'first'})
    await new Promise(resolve=>setTimeout(resolve,125))
    assert.equal(pending.length,2)
    pending[1].resolve({data:'final'})
    await new Promise(resolve=>setTimeout(resolve,125))
    assert.equal(pending.length,2,'static pages must not poll or self-schedule screenshots')
    assert.deepEqual(frames.map(frame=>frame.data),['first','final'])
    assert.deepEqual(frames[1].viewport,{width:576,height:644,scale:1,offsetTop:0})
    host.queueCapture(page);await host.remove(page.id)
    await new Promise(resolve=>setTimeout(resolve,15))
    assert.equal(pending.length,2,'closing a page cancels scheduled captures')
  } finally {await host.close()}
})

test('input reuses the focused page and restores metrics only when switching targets',async()=>{
 const host=new SidebarBrowserHost(),calls=[]
 host.rpc={call:async(method)=>{calls.push(method);return{}},socket:{close(){}}}
 for(const id of ['a','b'])host.pages.set(id,{id,sessionId:id,size:{width:576,height:644},pixelRatio:2,listeners:new Set()})
 try{
  for(let i=0;i<10;i++)await host.action({id:'a',action:'text',text:'x'})
  assert.equal(calls.filter(m=>m==='Page.bringToFront').length,1)
  assert.equal(calls.filter(m=>m==='Emulation.setDeviceMetricsOverride').length,1)
  await host.action({id:'b',action:'text',text:'y'});await host.action({id:'a',action:'text',text:'z'})
  assert.equal(calls.filter(m=>m==='Page.bringToFront').length,3)
  assert.equal(calls.filter(m=>m==='Input.insertText').length,12)
 }finally{await host.close()}
})

test('browser frames flush immediately through response buffering without waiting for another interaction',async()=>{
 const create=SidebarBrowserHost.prototype.create,subscribe=SidebarBrowserHost.prototype.subscribe
 let handler,close,delivered='',buffered='',headers
 SidebarBrowserHost.prototype.create=async function(input){this.pages.set(input.id,{id:input.id,listeners:new Set()});return{id:input.id}}
 SidebarBrowserHost.prototype.subscribe=async function(_id,send){send({type:'frame',data:'last-frame'});return()=>{}}
 const dispose=registerBrowserApi({connection:{admit:()=>({peer:{principal:{kind:'owner'}}})},webServer:{register(value){handler=value.handler;return()=>{}}}})
 try{
  await handler({method:'POST',headers:{'content-type':'application/json'},async *[Symbol.asyncIterator](){yield JSON.stringify({action:'create',id:'stream-page'})}},{writeHead(){},end(){}})
  await handler({method:'GET',url:'/api/kode/browser?stream=stream-page'},{writeHead(_status,value){headers=value},on(_event,fn){close=fn},write(value){buffered+=value},flush(){delivered+=buffered;buffered=''},end(){}})
  assert.match(delivered,/last-frame/)
  assert.equal(buffered,'')
  assert.match(headers['cache-control'],/no-transform/)
 }finally{close?.();await dispose();SidebarBrowserHost.prototype.create=create;SidebarBrowserHost.prototype.subscribe=subscribe}
})

test('high-density screenshots follow the scrolled CSS viewport instead of capturing a blank document origin',async()=>{
 const host=new SidebarBrowserHost();let capture
 host.rpc={call:async(method,params)=>{if(method==='Page.getLayoutMetrics')return{cssVisualViewport:{pageX:12,pageY:1400},visualViewport:{pageX:24,pageY:2800}};capture=params;return{data:'scrolled-frame'}},socket:{close(){}}}
 try{
  assert.equal((await host.capture({sessionId:'s',size:{width:576,height:644}})).data,'scrolled-frame')
  assert.deepEqual(capture.clip,{x:12,y:1400,width:576,height:644,scale:1})
  assert.equal(capture.optimizeForSpeed,true)
 }finally{await host.close()}
})

test('browser agent runs a fixed page operation on the existing sidebar tab with structured arguments', async () => {
  const host = new SidebarBrowserHost(), calls = []
  const expected = { url: 'https://sidebar.example/form', documentId: 123 }
  const snapshotId = '4a73f059-e2ab-4544-a20e-af3aa45f74cb'
  const value = { ok: true }
  let loaderId = 'initial-loader'
  host.rpc = {
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame', loaderId }, childFrames: [{ frame: { id: 'other-frame' } }] } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 4 }
      if (method === 'Runtime.callFunctionOn') return { result: { value } }
      return {}
    }, socket: { close() {} },
  }
  host.pages.set('other-tab', { sessionId: 'other-guest', listeners: new Set() })
  host.pages.set('sidebar-tab', { sessionId: 'sidebar-guest', listeners: new Set() })
  try {
    const command = { action: 'agent', id: 'sidebar-tab', kind: 'page' }
    const input = { action: 'type', expected, text: '\"); globalThis.injected = true; (\"' }
    assert.deepEqual(await host.action({ ...command, input }), value)
    assert.deepEqual(calls.map(({ method, sessionId }) => [method, sessionId]), [
      ['Page.getFrameTree', 'sidebar-guest'], ['Page.createIsolatedWorld', 'sidebar-guest'], ['Runtime.callFunctionOn', 'sidebar-guest'],
    ])
    assert.deepEqual(calls[1].params, { frameId: 'main-frame', worldName: 'kode-sidebar-browser-agent' })
    assert.deepEqual(calls[2].params.arguments, [{ value: input }])
    assert.equal(calls[2].params.executionContextId, 4)
    assert.equal(calls[2].params.functionDeclaration.includes(input.text), false)

    await host.action({ ...command, input: { action: 'snapshot', expected, snapshotId } })
    await host.action({ ...command, input: { action: 'click', expected, ref: { index: 0, identity: 'control', snapshotId } } })
    assert.equal(calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, 1)
    loaderId = 'new-loader'
    await host.action({ ...command, input: { action: 'snapshot', expected, snapshotId } })
    assert.equal(calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, 2)
  } finally { await host.close() }
})

test('browser agent rejects raw scripts, unscoped frames, and arbitrary keys before contacting Chromium', async () => {
  const host = new SidebarBrowserHost(), calls = []
  const expected = { url: 'https://sidebar.example/', documentId: 123 }
  host.rpc = { async call(method) { calls.push(method); return {} }, socket: { close() {} } }
  host.pages.set('sidebar-tab', { sessionId: 'sidebar-guest', listeners: new Set() })
  const command = { action: 'agent', id: 'sidebar-tab' }
  try {
    for (const action of [
      { kind: 'page', input: { action: 'eval', expected, expression: '1' } },
      { kind: 'page', input: { action: 'snapshot', expected, frameId: 'any-frame' } },
      { kind: 'page', input: { action: 'snapshot', expected: { url: 'file:///example' } } },
      { kind: 'page', input: { action: 'snapshot', expected, snapshotId: 'invalid' } },
      { kind: 'page', input: { action: 'click', expected, ref: { index: 100, identity: 'button', snapshotId: '4a73f059-e2ab-4544-a20e-af3aa45f74cb' } } },
      { kind: 'screenshot', expected, selector: 'body' },
      { kind: 'key', expected, keyCode: 'F12', phase: 'keyDown' },
      { kind: 'key', expected, keyCode: 'Enter', phase: 'keyDown', modifiers: 4 },
    ]) await assert.rejects(host.action({ ...command, ...action }))
    assert.deepEqual(calls, [])
  } finally { await host.close() }
})

test('browser agent screenshot and keyboard are limited to the expected page', async () => {
  const host = new SidebarBrowserHost(), calls = []
  const expected = { url: 'https://example.com/' }
  let guards = []
  host.rpc = {
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      if (method === 'Runtime.callFunctionOn') return { result: { value: guards.shift() } }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 70 } }
      if (method === 'Page.captureScreenshot') return { data: 'png-data' }
      return {}
    }, socket: { close() {} },
  }
  host.pages.set('sidebar-tab', { sessionId: 'sidebar-guest', size: { width: 800, height: 600 }, listeners: new Set() })
  const command = { action: 'agent', id: 'sidebar-tab', expected }
  try {
    guards = [{ ok: true }, { ok: true }]
    assert.deepEqual(await host.action({ ...command, kind: 'screenshot' }), { data: 'png-data', mimeType: 'image/png' })
    assert.deepEqual(calls.find(({ method }) => method === 'Page.captureScreenshot').params.clip, { x: 0, y: 70, width: 800, height: 600, scale: 1 })
    guards = [{ ok: true }, { changed: true }]
    assert.deepEqual(await host.action({ ...command, kind: 'screenshot' }), { changed: true })

    guards = [{ ok: true }, { changed: true }]
    assert.deepEqual(await host.action({ ...command, kind: 'key', keyCode: 'Enter', phase: 'keyDown' }), { ok: true })
    assert.deepEqual(await host.action({ ...command, kind: 'key', keyCode: 'Enter', phase: 'keyUp' }), { ok: true })
    const events = calls.filter(({ method }) => method === 'Input.dispatchKeyEvent')
    assert.deepEqual(events, [{ method: 'Input.dispatchKeyEvent', sessionId: 'sidebar-guest', params: { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 } }])
  } finally { await host.close() }
})

test('background targets isolate sessions and detect main-document SSO failures before load completes', async t => {
  const host = new SidebarBrowserHost()
  t.after(() => host.close())
  const calls = []
  let contexts = 0
  let targets = 0
  const original = 'https://app.example/start?secret=token'
  const login = 'https://bcp.passport.woa.com/login?callback=app'
  const rpc = host.rpc = {
    socket: { close() {} },
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-' + ++contexts }
      if (method === 'Target.createTarget') return { targetId: 'tab-' + ++targets }
      if (method === 'Target.attachToTarget') return { sessionId: params.targetId }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-' + sessionId } } }
      if (method === 'Page.navigate') {
        const emit = (method, data) => host.event({
          method, sessionId, params: { frameId: 'main-' + sessionId, type: 'Document', ...data },
        })
        await emit('Network.requestWillBeSent', { request: { url: original } })
        if (sessionId === 'tab-1') {
          await emit('Network.requestWillBeSent', { request: { url: login }, redirectResponse: { url: original, status: 302 } })
        } else {
          await emit('Network.responseReceived', { response: { url: original, status: 401 } })
        }
        return new Promise(() => {})
      }
      return {}
    },
  }
  host.launch = async () => rpc
  for (const [sessionId, loginHost] of [['A', 'bcp.passport.woa.com'], ['B', 'app.example']]) {
    const start = Date.now()
    await assert.rejects(host.execute(sessionId, { action: 'navigate', url: original }, {
      ephemeral: true, signal: AbortSignal.timeout(3000),
    }), { code: 'AUTH_REQUIRED', message: /需要登录/, loginHost, url: 'https://app.example/start' })
    assert.ok(Date.now() - start < 3000)
  }
  assert.deepEqual(calls.filter(call => call.method === 'Target.createTarget').map(call => call.params), [
    { url: 'about:blank', background: true, browserContextId: 'ctx-1' },
    { url: 'about:blank', background: true, browserContextId: 'ctx-2' },
  ])
  assert.equal(calls.filter(call => call.method === 'Network.enable').length, 2)
  assert.ok(!calls.some(call => call.method === 'Page.bringToFront'))
  for (const id of host.background.values()) await host.remove(id)
  assert.equal(calls.filter(call => call.method === 'Target.disposeBrowserContext').length, 2)
})

test('background navigation classifies status, probe and network failures independently', async t => {
  const host = new SidebarBrowserHost()
  t.after(() => host.close())
  const url = 'https://app.example/settings/password'
  for (const [status, probe, errorText, code] of [
    [403, undefined, undefined, 'NAV_FORBIDDEN'],
    [407, undefined, undefined, 'AUTH_REQUIRED'],
    [200, 'CAPTCHA_REQUIRED', undefined, 'CAPTCHA_REQUIRED'],
    [200, undefined, undefined, undefined],
    [undefined, undefined, 'net::ERR_NAME_NOT_RESOLVED', 'NAV_NETWORK'],
  ]) {
    const page = { id: 'test', background: true, frameId: 'main', sessionId: 'test', listeners: new Set(), state: { url } }
    host.pages.set(page.id, page)
    const start = Date.now()
    let probeAt
    const call = async (method, params) => {
      if (method === 'Page.navigate') {
        await host.event({ method: 'Network.responseReceived', sessionId: page.sessionId, params: {
          frameId: 'main', type: 'Document', response: { url, status },
        } })
        await host.event({ method: 'Page.domContentEventFired', sessionId: page.sessionId, params: {} })
        return { errorText }
      }
      if (method === 'Runtime.evaluate') {
        probeAt = Date.now()
        const value = status === 200 ? runInNewContext(params.expression, { document: {
          title: '账户设置 · 修改密码',
          querySelectorAll: selector => selector.includes(probe ? '.cf-turnstile' : 'input[type="password"]') ? [{ getClientRects: () => [{}] }] : [],
        } }) : probe
        assert.equal(value, probe)
        return { result: { value } }
      }
      if (method === 'Page.getNavigationHistory') return { entries: [{ url }], currentIndex: 0 }
      return {}
    }
    const result = host.navigateBackground(page, url, call, AbortSignal.timeout(3000))
    if (code) await assert.rejects(result, { code })
    else assert.equal((await result).url, url)
    if (status === 200 || status === 403) assert.ok(probeAt - start >= 1500)
  }
})

test('failed context disposal remains queued for retry', async t => {
  const host = new SidebarBrowserHost()
  t.after(() => host.close())
  let attempts = 0
  host.rpc = { socket: { close() {} }, async call(method) {
    if (method === 'Target.disposeBrowserContext' && ++attempts === 1) throw new Error('temporary failure')
    return {}
  } }
  host.pages.set('tab', { id: 'tab', browserContextId: 'isolated', listeners: new Set() })
  await host.remove('tab')
  assert.equal(host.contextDisposals.has('isolated'), true)
  await host.retryDisposals()
  assert.equal(attempts, 2)
  assert.equal(host.contextDisposals.size, 0)
})

test('cancellation disposes the isolated target and a partition change uses a fresh target', async t => {
  const host = new SidebarBrowserHost()
  t.after(() => host.close())
  let targets = 0
  const disposed = []
  const navigated = []
  const rpc = host.rpc = {
    socket: { close() {} },
    async call(method, params, sessionId, signal) {
      if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx' }
      if (method === 'Target.createTarget') return { targetId: 'tab-' + ++targets }
      if (method === 'Target.attachToTarget') return { sessionId: params.targetId }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Target.disposeBrowserContext') { disposed.push(params.browserContextId); return {} }
      if (method === 'Page.navigate') {
        navigated.push(sessionId)
        if (sessionId === 'tab-1') return { errorText: 'net::ERR_NAME_NOT_RESOLVED' }
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      return {}
    },
  }
  host.launch = async () => rpc
  const request = { action: 'navigate', url: 'https://example.test/' }
  await assert.rejects(host.execute('A', request, { ephemeral: false, signal: AbortSignal.timeout(1000) }), { code: 'NAV_NETWORK' })
  const cancel = new AbortController()
  const result = host.execute('A', request, { ephemeral: true, signal: cancel.signal })
  await new Promise(resolve => setImmediate(resolve))
  const start = Date.now()
  cancel.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.ok(Date.now() - start < 500)
  assert.deepEqual(navigated, ['tab-1', 'tab-2'])
  assert.deepEqual(disposed, ['ctx'])
  assert.equal(host.pages.size, 0)
})
