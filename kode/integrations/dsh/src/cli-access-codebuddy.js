/** CodeBuddy owns its browser authorization and credential store on the target host. */
import { z } from 'zod'
import { homedir } from 'node:os'
import { Readable, Writable } from 'node:stream'
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const methodIds = new Set(['iOA', 'external', 'internal'])
const vendorOrigins = new Set([
  'https://copilot.tencent.com', 'https://codebuddy.cn', 'https://www.codebuddy.cn',
  'https://codebuddy.ai', 'https://www.codebuddy.ai',
  'https://tencent.sso.copilot.tencent.com', 'https://tencent.sso.codebuddy.cn',
])

function manualAuth() {
  return Object.assign(new Error('请在目标主机运行 CodeBuddy 并输入 /login。'), { code: 'MANUAL_AUTH' })
}

function loginUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return
  try {
    const url = new URL(value)
    if (!vendorOrigins.has(url.origin) || url.username || url.password || url.hash) return
    if ([...url.searchParams.keys()].some(key => /^(?:token|access_token|refresh_token|id_token|authorization_code|code)$/i.test(key))) return
    return url.href
  } catch { return }
}

function openCodeBuddy(profile, executable, launch, onUrl, timeoutMs) {
  const proc = launch(executable, [...(profile.args ?? []), '--acp'], homedir(), profile.env)
  const app = client({ name: 'kode-dsh' })
  let closing, authenticating = false
  app.onNotification('_codebuddy.ai/authUrl', z.object({ authUrl: z.string() }), ({ params }) => {
    const url = loginUrl(params?.authUrl)
    if (!authenticating || closing) return
    if (url) onUrl?.(url)
    else connection.close(manualAuth())
  })
  const connection = app.connect(ndJsonStream(Writable.toWeb(proc.child.stdin), Readable.toWeb(proc.child.stdout), { maxMessageBytes: 1024 * 1024 }))
  const close = () => {
    if (!closing) {
      closing = Promise.resolve().then(() => proc.close())
      clearTimeout(timer)
      connection.close()
    }
    return closing
  }
  const timer = setTimeout(() => { void close().catch(() => {}) }, timeoutMs)
  timer.unref?.()
  proc.child.once('error', () => connection.close())
  proc.child.once('close', () => connection.close())
  return {
    close,
    initialize: () => connection.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'kode-dsh', version: '0.1.0' }, clientCapabilities: {} }),
    async status() {
      // Newer CodeBuddy versions include tokens and account details here. Discard them in this process.
      const result = await connection.agent.request('_codebuddy.ai/getUserInfo', {})
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (typeof result.userInfo?.userId === 'string' && result.userInfo.userId.trim()) return 'signed-in'
        if (result.userInfo == null && (Object.keys(result).length === 0 || Object.hasOwn(result, 'userInfo'))) return 'signed-out'
      }
      return 'unknown'
    },
    async authorize(methodId) {
      authenticating = true
      // The CLI polls the vendor and persists the credentials. No callback port or secret reaches DSH.
      await connection.agent.request('authenticate', { methodId })
    },
  }
}

export async function readCodeBuddyLogin(profile, executable, launch) {
  let cli
  try {
    cli = openCodeBuddy(profile, executable, launch, undefined, 10000)
    await cli.initialize()
    return await cli.status()
  } catch { return 'unknown' }
  finally { await cli?.close().catch(() => {}) }
}

export function startCodeBuddyLogin(profile, executable, launch, onUrl, timeoutMs = 300000) {
  const cli = openCodeBuddy(profile, executable, launch, onUrl, timeoutMs)
  const finished = (async () => {
    const info = await cli.initialize()
    // Explicit authenticate logs out any existing account; never invoke it on an inconclusive probe.
    const current = await cli.status().catch(() => 'unknown')
    if (current === 'signed-in') return true
    const configured = profile.env?.CODEBUDDY_INTERNET_ENVIRONMENT ?? process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    const method = info.authMethods?.find(item => methodIds.has(item.id) &&
      (!configured || item.id.toLowerCase() === configured.trim().toLowerCase()))
    if (current !== 'signed-out' || !method) throw manualAuth()
    await cli.authorize(method.id)
    return await cli.status() === 'signed-in'
  })().finally(cli.close)
  return { finished, close: cli.close }
}
