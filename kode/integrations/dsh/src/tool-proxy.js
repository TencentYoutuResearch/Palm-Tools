/** Per-Agent MCP bridge using the official SDK. Only a scoped loopback credential leaves the Host. */
import { execFile } from 'node:child_process'
import http from 'node:http'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

function mcpContent(items) {
  return items.flatMap(item => {
    if (item.type === 'inputText') return [{ type: 'text', text: item.text }]
    if (item.type === 'inputImage') {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(item.imageUrl)
      if (match) return [{ type: 'image', mimeType: match[1], data: match[2] }]
    }
    return []
  })
}

let bridge, probe
const routes = new Map()
const routeKey = credential => createHash('sha256').update(credential ?? '').digest('hex')
function acquireBridge() {
  if (!bridge) {
    const server = http.createServer((req, res) => {
      const handler = routes.get(routeKey(req.headers.authorization))
      if (!handler) return res.writeHead(401).end()
      void handler(req, res)
    })
    bridge = new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve(server))
    }).catch(error => { bridge = undefined; throw error })
  }
  return bridge
}

// Probe once, without passing any session credential. Older clap binaries
// reject the flag, while the proxy prints its own usage for --help.
function proxyCommand() {
  const binary = process.env.KODE_CLI_BIN || 'kode'
  const flag = '--stdio-mcp-proxy'
  return probe ??= new Promise(resolve => {
    execFile(binary, [flag, '--help'], { timeout: 2000, windowsHide: true }, (error, out, err) => {
      const supported = (!error && out.includes(flag)) || /usage: kode --stdio-mcp-proxy \[--url URL\]/i.test(err)
      resolve(supported ? { command: binary, args: [flag] }
        : { command: process.execPath, args: [fileURLToPath(new URL('./tool-proxy-stdio.js', import.meta.url))] })
    }).stdin?.end()
  })
}

export async function createToolProxy(tools, execute, { backend } = {}) {
  // Antigravity caches lazy schemas by server name. Give the authorized PA
  // catalog a distinct cache key, including its schema revision.
  const paCatalog = backend === 'antigravity' && tools.some(tool => tool.name.startsWith('pa_'))
  const catalogHash = paCatalog && createHash('sha256')
    .update(JSON.stringify(tools.map(({ name, description, parameters }) => [name, description, parameters])))
    .digest('hex').slice(0, 12)
  const serverName = paCatalog ? `kode-pa-${catalogHash}` : 'kode'
  const token = randomBytes(32).toString('hex'), root = await mkdtemp(join(tmpdir(), 'kode-agent-tools-'))
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, token, { mode: 0o600 })
  const transports = new Set()
  let server
  const command = await proxyCommand()
  try { server = await acquireBridge() }
  catch (error) { await rm(root, { recursive: true, force: true }); throw error }
  const credential = routeKey(`Bearer ${token}`)
  routes.set(credential, async (req, res) => {
    if (req.url !== '/mcp' || req.headers.host !== `127.0.0.1:${server.address().port}` || req.headers.origin) { res.writeHead(403).end(); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    const protocol = new Server({ name: 'kode-dsh-agent-tools', version: '0.1.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    transports.add(transport)
    const close = () => { transports.delete(transport); void transport.close(); void protocol.close() }
    res.once('close', close)
    protocol.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) }))
    protocol.setRequestHandler(CallToolRequestSchema, async request => {
      if (!routes.has(credential)) throw new Error('Agent tool proxy closed')
      if (!tools.some(t => t.name === request.params.name)) throw new Error('unadvertised Agent tool')
      const result = await execute(request.params.name, request.params.arguments ?? {})
      return { isError: !result.success, content: mcpContent(result.contentItems) }
    })
    try { await protocol.connect(transport); await transport.handleRequest(req, res) }
    catch { if (!res.headersSent) res.writeHead(500); res.end(); close() }
  })
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  return { url, tokenFile,
    definition: { name: serverName, ...command, env: [
      { name: 'KODE_TOOL_PROXY_URL', value: url }, { name: 'KODE_TOOL_PROXY_TOKEN_FILE', value: tokenFile },
      // Desktop's execPath is Electron. CLI-launched MCP processes do not
      // inherit the Host's Node mode and would otherwise open another GUI.
      ...(process.versions.electron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
    ] },
    async close() {
      if (!routes.delete(credential)) return
      const closing = []
      if (!routes.size) {
        bridge = undefined
        closing.push(new Promise(resolve => server.close(resolve)))
        server.closeAllConnections()
      }
      await Promise.allSettled([...closing, ...[...transports].map(t => t.close())])
      await rm(root, { recursive: true, force: true })
    },
  }
}
