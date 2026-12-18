#!/usr/bin/env node
// Run the installed DSH CLI in this process so the launcher can supply its
// bundled package manager instead of relying on a global pnpm on PATH.
import { pathToFileURL } from 'node:url'

// The replacement process owns the readiness protocol and Host lifetime.
import { fileURLToPath } from 'node:url'
import { damagedPlugin, probeLocalStyles } from './startup-health.mjs'

if (process.env.KODE_DSH_HANDOFF === String(process.pid)) {
  delete process.env.KODE_DSH_HANDOFF
  const installed = process.env.KODE_DSH_INSTALLED_STAMP
  delete process.env.KODE_DSH_INSTALLED_STAMP
  const lifetime = new AbortController()
  const write = process.stdout.write.bind(process.stdout)
  const log = process.stderr.write.bind(process.stderr)
  let buffer = '', diagnostics = '', probing = false, ready = false, stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    lifetime.abort()
    process.stdin.pause()
    setTimeout(() => process.exit(1), 5000).unref()
    process.kill(process.pid, 'SIGINT')
  }
  process.stdin.once('end', stop).once('close', stop).resume()
  // The control pipe should signal EOF, never outlive the HTTP server.
  process.stdin.unref?.()
  process.stderr.write = function (chunk, ...args) {
    if (!ready) diagnostics = (diagnostics + chunk).slice(-16384)
    return log(chunk, ...args)
  }
  process.once('exit', () => {
    if (!ready && !stopping && damagedPlugin(diagnostics)) {
      // Retry under the supervised launcher, which repairs the profile once.
      process.execve(process.execPath, [process.execPath, fileURLToPath(new URL('./start.mjs', import.meta.url))],
        { ...process.env, KODE_DSH_SUPERVISED: '1', KODE_DSH_REPAIR_RESUME: '1' })
    }
  })
  async function announce(line) {
    const url = new URL(line.slice('dsh web: '.length))
    if (url.hostname !== '127.0.0.1' || !url.searchParams.get('token')) throw new Error('Invalid readiness URL')
    write(process.env.KODE_DSH_PROBE_FRAME + '\n')
    delete process.env.KODE_DSH_PROBE_FRAME
    await probeLocalStyles(url)
    if (stopping) return
    ready = true
    diagnostics = ''
    process.stderr.write = log
    write(JSON.stringify({ type: 'kode.extension.ready', protocol_version: 1, url: url.href }) + '\n')
    if (installed) {
      const tgz = new URL('../vendor/kode-dsh.tgz', import.meta.url)
      void import('./stage-upgrade.mjs').then(({ stageUpgrade }) =>
        stageUpgrade(process.env.KODE_EXTENSION_DATA, tgz, installed, lifetime.signal, console.error)
      ).catch(error => { if (!stopping) console.error('background integration check skipped:', error.message) })
    }
  }
  process.stdout.write = function (chunk, encoding, callback) {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trimEnd()
      buffer = buffer.slice(end + 1)
      if (!line.startsWith('dsh web: http://127.0.0.1:')) log(line + '\n')
      else if (!probing) {
        probing = true
        void announce(line).catch(() => { log('DSH startup health check failed\n'); stop() })
      }
    }
    if (buffer.length > 65536) buffer = ''
    const done = typeof encoding === 'function' ? encoding : callback
    if (done) process.nextTick(done)
    return true
  }
}

const [entry, packageManagerJson, ...args] = process.argv.slice(2)
if (!entry || packageManagerJson === undefined) {
  throw new Error('run-dsh.mjs requires the DSH entry point and package manager')
}

const packageManager = JSON.parse(packageManagerJson)
process.argv = [process.argv[0], entry, ...args]
const { runCli } = await import(pathToFileURL(entry).href)
if (typeof runCli !== 'function') throw new Error('Installed DSH CLI does not export runCli')
await runCli({ packageManager })
