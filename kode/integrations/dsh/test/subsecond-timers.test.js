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

/** Blank Rust comments and string literals, keeping every newline and the
 *  offset of every other character, so a timer that is only named in prose or
 *  data is not counted and braces inside them do not open or close a block. */
export function maskRust(source) {
  const out = source.split('')
  const blank = (from, to) => { for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ' }
  let at = 0
  while (at < source.length) {
    const rest = source.slice(at)
    const raw = /^b?r(#*)"/.exec(rest)
    if (raw) {
      const close = source.indexOf(`"${raw[1]}`, at + raw[0].length)
      const end = close < 0 ? source.length : close + raw[1].length + 1
      blank(at, end); at = end; continue
    }
    const character = source[at], next = source[at + 1]
    if (character === '/' && next === '/') {
      const end = source.indexOf('\n', at)
      blank(at, end < 0 ? source.length : end); at = end < 0 ? source.length : end; continue
    }
    if (character === '/' && next === '*') {
      let depth = 1, end = at + 2
      while (end < source.length && depth) {
        if (source.startsWith('/*', end)) { depth++; end += 2 }
        else if (source.startsWith('*/', end)) { depth--; end += 2 }
        else end++
      }
      blank(at, end); at = end; continue
    }
    if (character === '"') {
      let end = at + 1
      while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1
      blank(at, end + 1); at = end + 1; continue
    }
    // A character literal such as 'x', '\n' or '\u{1F600}' is data; a lifetime such as 'a is not.
    const literal = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|.)|[^\\'])'/.exec(rest)
    if (literal) { blank(at, at + literal[0].length); at += literal[0].length; continue }
    at++
  }
  return out.join('')
}

function candidates(source, rust) {
  const matches = []
  const timers = rust
    ? /\b(interval|sleep)\s*\(\s*(?:[\w:]+::)?Duration::from_millis\(\s*(\d[\d_]*)\s*\)/g
    : /\b(setInterval|setTimeout)\s*\(([\s\S]{1,450}?),\s*(\d[\d_]*)\s*\)/g
  const code = rust ? maskRust(source) : source
  for (const match of code.matchAll(timers)) {
    const [, kind, callbackOrDelay, delay] = match
    if (Number((rust ? callbackOrDelay : delay).replaceAll('_', '')) >= 1000) continue
    const preceding = code.slice(0, match.index)
    const line = preceding.split('\n').length
    const lines = source.split('\n')
    if (lines.slice(Math.max(0, line - 2), line).some(text => allowance.test(text))) continue

    const inBlock = pattern => [...preceding.matchAll(pattern)].some(block => {
      if (rust) {
        const body = preceding.slice(block.index + block[0].length)
        return body.split('{').length >= body.split('}').length
      }
      let depth = 1
      for (const brace of preceding.slice(block.index + block[0].length).matchAll(/[{}]/g)) {
        depth += brace[0] === '{' ? 1 : -1
        if (depth === 0) return false
      }
      return true
    })
    if (rust) {
      if (inBlock(/#\[cfg\(test\)\][^{}]*\{/g)) continue
      if (kind === 'sleep' && (!inBlock(/\b(?:loop|while)\b[^{}]*\{/g) || inBlock(/\btokio::select!\s*\{/g))) continue
    } else if (kind === 'setTimeout') {
      // Scheduling a callback from outside its body does not make it periodic.
      const callback = callbackOrDelay.trim().match(/^(?:\(\)\s*=>\s*(?:\{\s*)?(?:void\s+)?(\w+)\(|(\w+)$)/)
      const name = callback?.[1] ?? callback?.[2]
      if (!name || !inBlock(new RegExp(`(?:function\\s+${name}\\b|\\b${name}\\s*=)[^{}]*\\{`, 'g'))) continue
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

test('a Rust timer that is only named in a comment or a string literal is not counted', () => {
  assert.equal(candidates('let note = "replaces sleep(Duration::from_millis(100)).await";', true).length, 0)
  assert.equal(candidates('let note = "a quote: \\" then sleep(Duration::from_millis(100))";', true).length, 0)
  assert.equal(candidates('let raw = r#"sleep(Duration::from_millis(100))"#; let bytes = br##"interval(Duration::from_millis(100))"##;', true).length, 0)
  assert.equal(candidates('// loop { sleep(Duration::from_millis(100)).await; }\nfn f() {}', true).length, 0)
  assert.equal(candidates('/* outer /* sleep(Duration::from_millis(100)) */ still a comment */ fn f() {}', true).length, 0)
  // A character literal is data and a lifetime is not a literal at all.
  assert.equal(candidates("let newline = '\\n'; let text: &'static str = \"\"; loop { sleep(Duration::from_millis(100)); }", true).length, 1)
  // A brace inside a string no longer closes the block that holds the timer.
  assert.equal(candidates('loop { let s = "}"; sleep(Duration::from_millis(100)).await; }', true).length, 1)
  const masked = maskRust('a "b\\nc" d\n// e\nf')
  assert.equal(masked.length, 'a "b\\nc" d\n// e\nf'.length)
  assert.equal(masked.replaceAll(' ', ''), 'ad\n\nf')
})
