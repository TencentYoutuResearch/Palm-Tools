import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
// Baseline records timers present at the P0 audit; existing P1–P3 work
// stays outside this change. Match each occurrence, so copies are new.
const paths = ['kode/crates', 'kode/integrations/dsh/src', 'kode/apps/gui/src',
  'kode/apps/gui/src-tauri/src', 'kode/apps/shell-electron']
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
const allowance = /subsecond-timer:\s*(event debounce|protocol input pacing|UI animation|bounded startup\/shutdown retry)\s+[-–]\s+\S/

function candidates(source, rust) {
  const matches = []
  const timers = rust
    ? /\b(interval|sleep)\s*\(\s*(?:[\w:]+::)?Duration::from_millis\(\s*(\d[\d_]*)\s*\)/g
    : /\b(setInterval|setTimeout)\s*\(([\s\S]{1,450}?),\s*(\d[\d_]*)\s*\)/g
  for (const match of source.matchAll(timers)) {
    const [, kind, callbackOrDelay, delay] = match
    if (Number((rust ? callbackOrDelay : delay).replaceAll('_', '')) >= 1000) continue
    const preceding = source.slice(0, match.index)
    const line = preceding.split('\n').length
    const lines = source.split('\n')
    if (lines.slice(Math.max(0, line - 2), line).some(text => allowance.test(text))) continue

    if (rust) {
      const depth = text => [...text].reduce((n, char) => n + (char === '{' ? 1 : char === '}' ? -1 : 0), 0)
      const inBlock = pattern => [...preceding.matchAll(pattern)].some(block =>
        depth(preceding.slice(block.index + block[0].lastIndexOf('{'))) > 0)
      if (inBlock(/#\[cfg\(test\)\][^{}]*\{/g)) continue
      if (kind === 'sleep' && (!inBlock(/\b(?:loop|while)\b[^{}]*\{/g) || inBlock(/\btokio::select!\s*\{/g))) continue
    } else if (kind === 'setTimeout') {
      // A named callback scheduled from its own body is a recursive timer.
      const callback = callbackOrDelay.trim().match(/^(?:\(\)\s*=>\s*(?:void\s+)?(\w+)\(|(\w+)$)/)
      const name = callback?.[1] ?? callback?.[2]
      if (!name || !new RegExp(`(?:function\\s+${name}\\b|\\b${name}\\s*=)[^{}]*\\{`).test(preceding)) continue
    }
    matches.push({ key: match[0].replace(/\s+/g, ' '), line })
  }
  return matches
}

const files = new Set(git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...paths).split('\0'))
const scoped = path => /\.(?:rs|[cm]?[jt]sx?|svelte)$/.test(path)
  && !/(?:^|\/)tests?\/|\.test\.|(?:^|[\/_])tests\.rs$/.test(path)
function scan(read) {
  const found = {}
  for (const path of files) {
    if (!scoped(path)) continue
    const source = read(path)
    if (source === undefined) continue
    const matches = candidates(source, path.endsWith('.rs'))
    if (matches.length) found[path] = matches
  }
  return found
}

test('new subsecond timers require a scoped justification', () => {
  const baseline = JSON.parse(readFileSync(new URL('./subsecond-timers-baseline.json', import.meta.url), 'utf8'))
  const current = scan(path => {
    try { return readFileSync(join(root, path), 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  })
  const violations = []
  for (const [path, matches] of Object.entries(current)) {
    const previous = baseline[path] ?? []
    for (const { key, line } of matches) {
      const existing = previous.indexOf(key)
      if (existing >= 0) previous.splice(existing, 1)
      else violations.push(`${path}:${line} ${key}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('the timer scan detects the targeted forms and scoped exemptions', () => {
  assert.equal(candidates('setInterval(() => refresh(), 500)', false).length, 1)
  assert.equal(candidates('function repeat() { setTimeout(repeat, 500) }', false).length, 1)
  assert.equal(candidates('loop { tokio::time::sleep(Duration::from_millis(500)).await; }', true).length, 1)
  assert.equal(candidates('tokio::time::interval(Duration::from_millis(500))', true).length, 1)
  assert.equal(candidates('#[cfg(test)] mod tests { fn check() { loop { sleep(Duration::from_millis(500)); } } }', true).length, 0)
  assert.equal(candidates('// subsecond-timer: UI animation - advances a visible sprite\nsetInterval(tick, 180)', false).length, 0)
})
