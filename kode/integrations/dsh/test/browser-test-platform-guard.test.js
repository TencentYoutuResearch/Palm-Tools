import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

// The DSH browser tests run on macOS and on the ubuntu PR runner. Editing shortcuts follow the
// platform the page reports through `navigator.platform`: Command on Apple systems, Control
// elsewhere (CDP key modifiers Meta = 4, Ctrl = 2). An undo or redo keystroke sent with a literal
// modifier mask passes on one of the two runners and never undoes on the other, where the draft
// simply stays as the keystrokes before it left it. Derive the accelerator from the page instead,
// as `composer-recall.test.js` does.
const literalUndoRedoAccelerator = /\(\s*['"][zy]['"]\s*,\s*\d+\s*\)|\bkey:\s*['"][zy]['"](?=[^}]*\bmodifiers:\s*\d+\b)/

test('browser tests derive undo and redo accelerators from the page platform, never from a literal CDP modifier mask', () => {
  const directory = new URL('.', import.meta.url)
  const offenders = readdirSync(directory).filter(name => name.endsWith('.test.js')).flatMap(name =>
    readFileSync(new URL(name, directory), 'utf8').split('\n')
      .flatMap((line, index) => literalUndoRedoAccelerator.test(line) ? [`${name}:${index + 1}: ${line.trim()}`] : []))
  assert.deepEqual(offenders, [])
})
