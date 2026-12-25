#!/usr/bin/env node
// Stands in for Chrome where the teardown of test/headless-chrome.js is tested.
// Like Chrome it announces a DevTools endpoint on stderr and starts helpers
// that inherit that stderr and still write into the profile while they stop.
// The profile is read from --user-data-dir=, or from FAKE_CHROME_PROFILE.
// FAKE_CHROME_MODE selects the behaviour:
//   (unset)    the browser exits on SIGTERM; its helpers flush and exit
//   stubborn   the browser and its helpers ignore SIGTERM
//   crash      the browser exits by itself shortly after it has started
//   fail       the browser exits before it announces the endpoint
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prefix = '--user-data-dir='
const profile = process.env.FAKE_CHROME_PROFILE
  ?? process.argv.find(arg => arg.startsWith(prefix)).slice(prefix.length)
const mode = process.env.FAKE_CHROME_MODE ?? ''

if (mode === 'fail') process.exit(1)

const helper = `
  const { mkdirSync, writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  const profile = process.env.FAKE_CHROME_PROFILE
  const flush = () => {
    mkdirSync(join(profile, 'Default'), { recursive: true })
    writeFileSync(join(profile, 'Default', 'flushed-on-shutdown'), '')
    writeFileSync(profile + '.flushed', '')
    process.exit(0)
  }
  process.on('disconnect', () => setTimeout(flush, 30)) // The browser is gone; its helpers linger.
  process.on('SIGTERM', process.env.FAKE_CHROME_MODE === 'stubborn' ? () => {} : () => setTimeout(flush, 80))
  process.send('ready')
  setInterval(() => {}, 1000)
`
let ready = 0
for (let index = 0; index < 2; index++) {
  const child = spawn(process.execPath, ['-e', helper], {
    env: { ...process.env, FAKE_CHROME_PROFILE: profile },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  child.on('error', () => {})
  // The endpoint is announced once the helpers exist, as it is in Chrome.
  child.on('message', () => { if (++ready === 2) process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake\n') })
}

if (mode === 'stubborn') process.on('SIGTERM', () => {})
if (mode === 'crash') setTimeout(() => process.exit(0), 300)
setInterval(() => {}, 1000)
