// npm build/package uses the native build entry point on each host.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packaging = process.argv.includes('--package')
const windows = process.platform === 'win32'
const command = windows ? 'powershell.exe' : 'bash'
const args = windows
  ? ['-NoProfile', '-File', join(here, 'build.ps1'), ...(packaging ? ['-Package'] : [])]
  : [join(here, 'build.sh'), ...(packaging ? ['--package'] : [])]
const result = spawnSync(command, args, { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
