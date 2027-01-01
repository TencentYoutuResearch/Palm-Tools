import { readFileSync } from 'node:fs'

const INCLUDE = /^[ \t]*\/\/ @include ([a-z][a-z0-9-]*\.(?:js|css))\r?\n/gm

export function readSection(file, read = name => readFileSync(new URL('../src/agent-client/' + name, import.meta.url), 'utf8')) {
  const source = read(file)
  return source.replace(INCLUDE, (_, child) => readSection(child, read))
}
