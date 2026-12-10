/** One short-lived, owner-only terminal for agy's native plugin OAuth panel. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { HOST_ONLY_ENV } from './agent-profiles.js'
import { findExecutable } from './agent-defaults.js'

export function createAgyMcpTerminal(subprocess, { timeout = 10 * 60 * 1000 } = {}) {
  const maxOutput = 1024 * 1024
  let active, disposed = false
  function end(job) {
    job.stop.abort()
    return job.cleanup ??= (async () => {
      await job.started.catch(() => {})
      try { await job.process?.terminate() }
      finally { if (job.cwd) await rm(job.cwd, { recursive: true, force: true }) }
    })()
  }
  async function drop(job) {
    clearTimeout(job.timer)
    try { await end(job) } finally { if (active === job) active = undefined }
  }
  async function open(profile) {
    if (disposed || !subprocess?.spawnTerminal) throw new Error('此主机暂不支持打开授权终端。请在该主机运行 agy，输入 /plugin 后完成登录。')
    if (profile.type !== 'antigravity') throw new Error('此授权入口仅用于 Antigravity。')
    if (active && !active.done) throw new Error('已有一个 Antigravity 授权终端打开。')
    const previous = active
    const job = { id: randomUUID(), stop: new AbortController(), chunks: [], size: 0, offset: 0 }
    active = job
    job.started = (async () => {
      if (previous) await drop(previous)
      const binary = await findExecutable(profile.executable, profile.env?.PATH)
      if (!binary) throw new Error('目标主机未安装 agy，或 Agent 路径不正确。')
      job.stop.signal.throwIfAborted()
      job.cwd = await mkdtemp(join(tmpdir(), 'kode-agy-mcp-'))
      job.stop.signal.throwIfAborted()
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(name))), ...profile.env }
      for (const name of HOST_ONLY_ENV) env[name] = undefined
      job.process = await subprocess.spawnTerminal({
        argv: [binary, '-i', '/plugin'], cwd: job.cwd, env,
        cols: 90, rows: 24, terminalType: 'xterm-256color', graceMs: 1000, signal: job.stop.signal,
      })
      const output = job.process.output
      const drained = finished(output, { cleanup: true })
      output.setEncoding('utf8')
      output.on('data', data => {
        // Reply with chunks rather than slicing UTF-8 in the middle of a character.
        job.chunks.push(data); job.size += Buffer.byteLength(data)
        while (job.size > maxOutput && job.chunks.length > 1) {
          job.size -= Buffer.byteLength(job.chunks.shift()); job.offset++
        }
      })
      void Promise.allSettled([job.process.done, drained]).then(() => {
        job.done = true
        return end(job)
      }).catch(() => {})
      job.stop.signal.throwIfAborted()
    })()
    job.timer = setTimeout(() => { void drop(job).catch(() => {}) }, timeout)
    job.timer.unref?.()
    try {
      await job.started
      return { id: job.id }
    } catch (error) {
      await drop(job).catch(() => {})
      throw error
    }
  }
  async function action(input) {
    const job = active
    if (input.action === 'mcp-terminal-close' && (!job || job.id !== input.terminalId)) return {}
    if (!job?.process || job.id !== input.terminalId) throw new Error('授权终端已关闭。')
    if (input.action === 'mcp-terminal-close') {
      await drop(job)
      return {}
    }
    if (input.action === 'mcp-terminal-read') {
      const offset = input.offset
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.offset + job.chunks.length) throw new Error('无效的终端输出位置。')
      const start = Math.max(0, offset - job.offset)
      return { output: job.chunks.slice(start).join(''), offset: job.offset + job.chunks.length, reset: offset < job.offset, done: Boolean(job.done) }
    }
    if (job.done || job.stop.signal.aborted) throw new Error('授权终端进程已结束。')
    if (input.action === 'mcp-terminal-write') {
      if (typeof input.text !== 'string' || Buffer.byteLength(input.text) > 16384) throw new Error('终端输入过长。')
      await job.process.write(input.text)
    } else if (input.action === 'mcp-terminal-resize') {
      const { cols, rows } = input
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > 250 || rows < 8 || rows > 80) throw new Error('无效的终端尺寸。')
      await job.process.resize(cols, rows)
    } else throw new Error('无效的授权终端操作。')
    return {}
  }
  return {
    open, action,
    close() { disposed = true; return active && drop(active) },
  }
}
