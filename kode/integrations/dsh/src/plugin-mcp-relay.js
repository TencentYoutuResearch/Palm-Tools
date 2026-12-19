import { spawn } from 'node:child_process'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [command, cwd, ...args] = process.argv.slice(2)
if (command) {
  // ACP v1 stdio definitions have no cwd field.
  const child = spawn(command, args, { cwd, stdio: 'inherit' })
  child.on('error', error => {
    console.error(error.message)
    process.exitCode = 1
  })
  child.on('exit', code => { process.exitCode = code ?? 1 })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
} else {
  // ACP agents may support only stdio. Forward the MCP protocol so the remote
  // server still negotiates its own capabilities with the agent.
  const { type, url, headers } = JSON.parse(process.env.KODE_PLUGIN_MCP_REMOTE)
  const requestInit = { headers }
  const remote = type === 'sse'
    ? new SSEClientTransport(new URL(url), {
        requestInit,
        eventSourceInit: { fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }) },
      })
    : new StreamableHTTPClientTransport(new URL(url), { requestInit })
  const local = new StdioServerTransport()
  const fail = error => {
    console.error(error.message)
    process.exit(1)
  }
  remote.onerror = local.onerror = fail
  remote.onmessage = message => local.send(message).catch(fail)
  local.onmessage = message => remote.send(message).catch(fail)
  local.onclose = () => remote.close().catch(fail)
  await remote.start()
  await local.start()
}
