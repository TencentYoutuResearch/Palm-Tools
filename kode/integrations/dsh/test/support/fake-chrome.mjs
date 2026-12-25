#!/usr/bin/env node
// Stands in for Chrome where the teardown of test/headless-chrome.js is tested.
// Like Chrome it announces a DevTools endpoint on stderr and starts helpers
// that inherit that stderr and still write into the profile while they stop.
// The profile is read from --user-data-dir=, or from FAKE_CHROME_PROFILE.
// FAKE_CHROME_MODE selects the behaviour:
//   (unset)    the browser exits on SIGTERM; its helpers flush and exit
//   stubborn   the browser and its helpers ignore SIGTERM
//   lingering  like (unset), but one helper keeps an stderr of its own, ignores
//              SIGTERM and flushes 150ms after the browser is gone
//   crash      the browser exits by itself shortly after it has started
//   abort      the browser kills itself with SIGKILL before it announces the endpoint
//   fail       the browser exits before it announces the endpoint
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prefix = '--user-data-dir='
const profile = process.env.FAKE_CHROME_PROFILE
  ?? process.argv.find(arg => arg.startsWith(prefix)).slice(prefix.length)
const mode = process.env.FAKE_CHROME_MODE ?? ''

if (mode === 'abort') setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50)
if (mode === 'fail') process.exit(1)

const helper = index => `
  const { mkdirSync, writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  const profile = process.env.FAKE_CHROME_PROFILE
  const flush = () => {
    mkdirSync(join(profile, 'Default'), { recursive: true })
    writeFileSync(join(profile, 'Default', 'flushed-on-shutdown'), '')
    writeFileSync(profile + '.flushed', '')
    process.exit(0)
  }
  const lingering = ${index} === 0 && process.env.FAKE_CHROME_MODE === 'lingering'
  if (lingering || process.env.FAKE_CHROME_MODE === 'stubborn') process.on('SIGTERM', () => {})
  else process.on('SIGTERM', () => setTimeout(flush, 80))
  process.on('disconnect', () => setTimeout(flush, lingering ? 150 : 30)) // The browser is gone; its helpers linger.
  process.send('ready')
  setInterval(() => {}, 1000)
`

if (mode !== 'abort') {
  let ready = 0
  for (let index = 0; index < 2; index++) {
    // A lingering helper keeps an stderr of its own, so `close` does not wait for it.
    const lingering = mode === 'lingering' && index === 0
    const child = spawn(process.execPath, ['-e', helper(index)], {
      env: { ...process.env, FAKE_CHROME_PROFILE: profile },
      stdio: lingering ? ['ignore', 'ignore', 'ignore', 'ipc'] : ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    child.on('error', () => {})
    // The endpoint is announced once the helpers exist, as it is in Chrome.
    child.on('message', () => { if (++ready === 2) process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake\n') })
  }
}

if (mode === 'stubborn') process.on('SIGTERM', () => {})
if (mode === 'crash') setTimeout(() => process.exit(0), 300)
setInterval(() => {}, 1000)
