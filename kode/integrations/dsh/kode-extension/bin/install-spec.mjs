// Loaded only by the Node 24+ `dsh plugin add` child. In dsh 0.2.3-alpha.4
// operations.js treats name@file:... as a registry range and runs pnpm view.
// Reuse its own name and absolute-path validation, without changing the argv
// passed to pnpm or modifying the installed runtime.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// pnpm 11.2.2 checks the old lock before replacing the tarball. It treats
// file: entries with integrity as registry packages and asks npm for a
// publish date. Exempt just the locked Kode version in this add process.
const vendored = /^file:.*[/\\]kode-dsh-[a-f0-9]{12}\.tgz$/
async function excludeLocalRelease(profile) {
  const lockPath = join(profile, 'pnpm-lock.yaml')
  if (!existsSync(lockPath)) return
  const vendor = new URL('../vendor/js-yaml.mjs', import.meta.url)
  const yaml = await import(existsSync(vendor) ? vendor : 'js-yaml')
  const readYaml = path => yaml.load(readFileSync(path, 'utf8'), { schema: yaml.FAILSAFE_SCHEMA })
  const lock = readYaml(lockPath)
  const ref = lock?.importers?.['.']?.dependencies?.['@kode/dsh']?.version
  if (typeof ref !== 'string' || !vendored.test(ref)) return
  const version = lock.packages?.[`@kode/dsh@${ref}`]?.version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return

  // pnpm replaces the workspace list when an environment override is set.
  const key = 'PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE'
  const inherited = process.env[key] ?? process.env[key.toLowerCase()]
  const workspace = join(profile, 'pnpm-workspace.yaml')
  let existing = []
  if (inherited) existing = inherited.trimStart().startsWith('[') ? JSON.parse(inherited) : [inherited]
  else if (existsSync(workspace)) existing = readYaml(workspace)?.minimumReleaseAgeExclude ?? []
  if (!Array.isArray(existing)) return
  delete process.env[key.toLowerCase()]
  process.env[key] = JSON.stringify([...new Set([...existing, `@kode/dsh@${version}`])])
}

const prefix = '@kode/dsh@'
if (process.env.DSH_HOME && process.argv.some(arg => arg.startsWith(prefix) && vendored.test(arg.slice(prefix.length)))) {
  await excludeLocalRelease(join(process.env.DSH_HOME, 'profiles', 'kode'))
}

let parse
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== './install-spec.js' ||
        !context.parentURL?.endsWith('/@deepseek-ai/dsh-plugin-manager/lib/types/operations.js')) {
      return nextResolve(specifier, context)
    }
    const original = new URL(specifier, context.parentURL)
    parse = createRequire(import.meta.url)(fileURLToPath(original)).parseInstallSpec
    return { url: import.meta.url, shortCircuit: true }
  },
})

export function parseInstallSpec(raw) {
  const parsed = parse(raw)
  if (parsed.kind !== 'registry' || !parsed.range?.startsWith('file:')) return parsed
  return { ...parse(parsed.range), name: parsed.name, spec: parsed.spec }
}
