import { once } from 'node:events'
import { createServer } from 'node:http'

// Sidebar pages must never share the privileged DSH extension origin.
export async function startBrowserFixture() {
  const server = createServer((req, res) => {
    if (req.url !== '/browser') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><p id="smoke">/browser</p>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/browser`,
    close: () => server.close(),
  }
}
