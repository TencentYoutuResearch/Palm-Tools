import { archiveFolders } from '../packages/transport/desktop-files.js'
import { createModelCatalogReader } from '../packages/transport/model-catalog.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import{waitForSessionService}from'../packages/transport/readiness.js'
import{readFile}from'node:fs/promises'
import vm from'node:vm'
import { installInterfacePreferences } from '../packages/transport/interface.js'
import { registerSessionReadiness } from '../src/host-admission.js'
const clientSource=await readFile(new URL('../packages/transport/client-source.js',import.meta.url),'utf8')
test('session subscription waits for the native controller without reading the SSH catalog', async () => {
 const calls = [], statuses = [503, 204]
 const fetcher = async (path, options) => {
   calls.push([path, options.method])
   const status = statuses.shift()
   return { status, ok: status === 204 }
 }
 assert.equal(await waitForSessionService(fetcher, new AbortController().signal, {timeoutMs:500,retryMs:1}), true)
 assert.deepEqual(calls, [['/api/kode/session-ready','GET'], ['/api/kode/session-ready','GET']])
})
test('older Hosts use the owner read endpoint when the probe is absent or served by an HTML fallback', async () => {
 for (const missing of [404, 405, 200]) {
   const calls = []
   const fetcher = async (path, {method}) => {
     calls.push([path, method])
     const status = path.endsWith('/session-ready') ? missing : 200
     return {status, ok:status === 200}
   }
   assert.equal(await waitForSessionService(fetcher,new AbortController().signal),true)
   assert.deepEqual(calls,[['/api/kode/session-ready','GET'],['/api/kode/project-hosts','GET']])
 }
})
test('readiness requires both mounted services and the owner on both carrier generations', () => {
 const services = new Map()
 let checked = 0
 const owner = {principal:{kind:'owner'}}, guest = {principal:{kind:'guest'}}
 const route = registerSessionReadiness({
   webServer:{register:route => route},
   connection:{admit:req => req.peer ? {peer:req.peer} : {rejection:401}},
   get(key) { checked++; return services.get(key) },
 })
 function request(method, peer, fallbackPeer) {
   let status
   route.handler({method, peer:fallbackPeer}, {writeHead(code, headers) {status=code;assert.equal(headers['cache-control'],'no-store')}, end() {}}, peer)
   return status
 }
 assert.equal(route.path,'/api/kode/session-ready')
 assert.equal(request('GET'),401)
 assert.equal(request('GET',guest),403)
 assert.equal(request('POST',owner),405)
 assert.equal(checked,0)
 assert.equal(request('GET',owner),503)
 services.set('sessionController', {})
 assert.equal(request('GET',owner),503)
 services.set('kodeProjectHosts', {})
 assert.equal(request('GET',undefined,owner),204)
 services.delete('sessionController')
 assert.equal(request('GET',owner),503)
 services.set('sessionController', {})
 services.delete('kodeProjectHosts')
 assert.equal(request('GET',owner),503)
})
test('installer readiness waits until first prompts can use the Agent registry', () => {
 const services = new Map([['sessionController', {}], ['kodeProjectHosts', {}]])
 const route = registerSessionReadiness({ webServer: { register: value => value }, get: key => services.get(key) }, { agents: true })
 const status = () => {
   let code
   route.handler({ method: 'GET' }, { writeHead(value) { code = value }, end() {} }, { principal: { kind: 'owner' } })
   return code
 }
 assert.equal(route.path, '/api/kode/agent-ready')
 assert.equal(status(), 503)
 const runtime = { initialSelectionInstalled: true }
 services.set('kodeAgents', runtime)
 services.set('kodeNativeFactory', {})
 assert.equal(status(), 503)
 runtime.ensureInitialSelection = () => {}
 assert.equal(status(), 204)
})
test('auth failures remain visible to the carrier and startup cancellation releases its wait',async()=>{
 let calls=0
 assert.equal(await waitForSessionService(async()=>{calls++;return{status:401,ok:false}},new AbortController().signal),false);assert.equal(calls,1)
 const stop=new AbortController(),waiting=waitForSessionService(async()=>({status:503,ok:false}),stop.signal,{timeoutMs:5000,retryMs:2000})
 stop.abort(new Error('unloaded'));await assert.rejects(waiting,/unloaded/)
})
for (const [page, carrier, expected] of [
 ['dsh-app://app/', { streamBaseUrl: 'http://127.0.0.1:49000', ownsHost: true }, 'ws://127.0.0.1:49000'],
 ['https://kode.example/', undefined, 'wss://kode.example'],
 ['http://localhost:49000/', undefined, 'ws://localhost:49000'],
]) test(`transport uses the physical Host carrier for ${page}`, async () => {
 class Socket { constructor(url) { this.url = new URL(url) } }
 let installed
 const ctx = {
  AbortController, URL, createModelCatalogReader, archiveFolders, waitForSessionService, installInterfacePreferences, installSessionNotifications() {},
  __DSH_TRANSPORT__: carrier,
  window: { location: new URL(page) }, WebSocket: Socket,
  fetch: async () => ({status:200, ok:true}),
  effect() {}, provide() {},
  installConnection(_ctx, options) { installed = options.transport },
 }
 vm.runInNewContext(clientSource.split('\n').filter(line => !line.startsWith('import ')).join('\n').replaceAll('export ', ''), ctx)
 await ctx.apply(ctx)
 assert.equal(installed.streamBaseUrl, carrier?.streamBaseUrl)
 assert.equal(installed.ownsHost, carrier?.ownsHost)
 for (const input of ['/api/remote.mux?probe=1', `${expected}/api/remote.mux?probe=1`]) {
  assert.equal(installed.createWebSocket(input).url.href, `${expected}/api/remote.mux?probe=1`)
 }
})

test('transport re-pulls interface preferences after waitForSessionService resolves on cold start', async () => {
  let sessionReady = false
  let prefCalls = 0
  const effects = []
  const provided = new Map()
  const fetch = async path => {
    if (path === '/api/kode/session-ready') {
      if (!sessionReady) {
        sessionReady = true
        return { status: 503, ok: false }
      }
      return { status: 204, ok: true }
    }
    if (path === '/api/kode/interface-preferences') {
      prefCalls += 1
      if (!sessionReady) return { status: 404, ok: false, json: async () => ({}) }
      return { status: 200, ok: true, json: async () => ({ tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }) }
    }
    return { status: 200, ok: true, json: async () => ({}) }
  }
  const ctx = {
    AbortController, URL, createModelCatalogReader, archiveFolders,
    waitForSessionService: (fetcher, signal) => waitForSessionService(fetcher, signal, { timeoutMs: 2000, retryMs: 5 }),
    installInterfacePreferences: (targetCtx) => installInterfacePreferences(targetCtx, {
      fetch,
      localStorage: { getItem: () => null, setItem() {} },
      window: { addEventListener() {}, removeEventListener() {} },
    }, { retryDelays: [5000] }),
    installSessionNotifications() {},
    window: { location: new URL('http://127.0.0.1:49000/') },
    WebSocket: class { constructor(url) { this.url = new URL(url) } },
    fetch,
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
    provide(name, service) { provided.set(name, service); this[name] = service },
    installConnection() {},
  }
  vm.runInNewContext(clientSource.split('\n').filter(line => !line.startsWith('import ')).join('\n').replaceAll('export ', ''), ctx)
  await ctx.apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(provided.get('kodeTransport')?.archiveFolders, archiveFolders)
  assert.ok(prefCalls >= 2, 'interface preferences pulled before readiness and refreshed after session-ready')
  assert.equal(provided.get('kodeInterface')?.getSnapshot()?.avatarBackground, 'motion')
  for (const dispose of effects) dispose()
})
