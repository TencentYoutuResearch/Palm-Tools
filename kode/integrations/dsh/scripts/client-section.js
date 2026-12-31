import { readFileSync } from 'node:fs'

export function readSection(file) {
  const source = readFileSync(new URL('../src/agent-client/' + file, import.meta.url), 'utf8')
  return source.replace(/^[ \t]*\/\/ @include ([a-z][a-z0-9-]*\.(?:js|css))\r?\n/gm, (_, child) => readSection(child))
}
