import { build } from 'esbuild'
import { createDelegationRolesProposalKit } from '../src/delegation-roles-card.js'
import { desktopUpdateState } from '../src/desktop-update-contract.mjs'
import { queueOrigin } from '../src/queue-steering.js'
import { relayPattern } from '../src/relay-pattern.js'
import { resolveKodeSessionTool } from '../src/session-tool-name.js'
import { check, dictionaries, readTable } from './i18n-table.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = new URL('../src/agent-client.js', import.meta.url)
const parts = new URL('../src/agent-client/', import.meta.url)
const localFileLinks = new URL('../packages/chat/local-file-links.js', import.meta.url)
const defaultOutputDir = fileURLToPath(new URL('../lib/', import.meta.url))
const includes = /^[ \t]*\/\/ @include ([a-z][a-z0-9-]*\.js)\r?\n/gm

// DSH serves this export in a classic script combo. Expand the sections in
// place to preserve the factory's shared bindings and per-activation state.
export async function readAgentClientSource() {
  const source = await readFile(entry, 'utf8')
  const table = await readTable()
  const problems = check(table)
  if (problems.length) throw new Error(`locale/table/messages.json: ${problems.join('; ')}`)
  const sections = [...source.matchAll(includes)]
  const [bodies, localFileLinksBody] = await Promise.all([
    Promise.all(sections.map(([, file]) => readFile(new URL(file, parts), 'utf8'))),
    readFile(localFileLinks, 'utf8'),
  ])
  const zip = await build({
    stdin: { contents: "export { zipSync } from 'fflate'", resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
    bundle: true, write: false, format: 'iife', globalName: 'paZip', minify: true,
  })
  let index = 0
  return source.replace(includes, () => bodies[index++])
    .replace('/* @paZip */', () => zip.outputFiles[0].text)
    .replace('/* @localMarkdownFileLinks */', () => localFileLinksBody.trimEnd())
    .replace('/* @desktopUpdateState */ null', () => desktopUpdateState.toString())
    .replace('/* @queueOrigin */ null', () => queueOrigin.toString())
    .replace('/* @relayPattern */ null', () => relayPattern.toString())
    .replace('/* @resolveKodeSessionTool */ null', () => resolveKodeSessionTool.toString())
    .replace('/* @delegationRolesProposalKit */ null', () => createDelegationRolesProposalKit.toString())
    .replace('/* @localeTable */ null', () => JSON.stringify(dictionaries(table)))
}

export async function buildAgentClient(outputDir = defaultOutputDir) {
  const source = await readAgentClientSource()
  await mkdir(outputDir, { recursive: true })
  await writeFile(join(outputDir, 'agent-client.js'), source)
}

if (import.meta.main) await buildAgentClient()
