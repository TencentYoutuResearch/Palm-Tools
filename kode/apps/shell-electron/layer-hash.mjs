// Include generated outputs so a clean, partial build or manual edit invalidates the cache.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const hash = createHash('sha256')
hash.update(JSON.stringify([process.version, process.platform, process.arch,
  Object.entries(process.env).filter(([key]) => /^(NODE_ENV$|VITE_)/.test(key)).sort()]))
function visit(path) {
  const stat = statSync(path, { throwIfNoEntry: false })
  hash.update(JSON.stringify([path, stat?.mode, stat?.size]))
  if (!stat) return
  if (stat.isDirectory()) {
    for (const name of readdirSync(path).sort()) {
      if (['node_modules', '.git', 'target', 'dist', 'src-tauri'].includes(name)) continue
      visit(join(path, name))
    }
  } else if (stat.isFile()) hash.update(readFileSync(path))
}
for (const path of process.argv.slice(2)) visit(path)
console.log(hash.digest('hex'))
