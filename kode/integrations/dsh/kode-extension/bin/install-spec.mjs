// Loaded only by the Node 24+ `dsh plugin add` child. In dsh 0.2.3-alpha.4
// operations.js treats name@file:... as a registry range and runs pnpm view.
// Reuse its own name and absolute-path validation, without changing the argv
// passed to pnpm or modifying the installed runtime.
import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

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
