import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withInstallLock } from './install-lock.mjs'

// Both the supervisor and execve replacement check after readiness. Never
// replace dependencies of a running Host or stage over a newer installation.
export async function stageUpgrade(data, tgz, installed, signal, log) {
  const archive = await readFile(tgz, { signal })
  if (installed.endsWith(':' + createHash('sha256').update(archive).digest('hex'))) return
  await withInstallLock(data, async () => {
    if ((await readFile(join(data, 'plugin.stamp'), 'utf8')).trim() !== installed) return
    const pending = join(data, 'plugin.pending.tgz')
    await writeFile(pending + '.tmp', archive, { signal })
    await rename(pending + '.tmp', pending)
    log('staged vendored integration upgrade for next launch')
  }, { signal, waitMs: 0, log })
}
