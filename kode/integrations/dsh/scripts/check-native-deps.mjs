/**
 * Fails fast when npm skipped the optional platform binary behind
 * `@deepseek-ai/node-addon-system`. The JSONL session store takes a POSIX flock
 * through it, so `npm ci --omit=optional` only surfaces later as
 * MODULE_NOT_FOUND deep inside the test run.
 */
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.platform !== 'linux' && process.platform !== 'darwin') {
  console.log(`native addon check skipped: flock is unsupported on ${process.platform}-${process.arch}`)
  process.exit(0)
}

// Resolve from the package that owns the dependency, not from this workspace.
const fromWorkspace = createRequire(import.meta.url)
const fromStore = createRequire(fromWorkspace.resolve('@deepseek-ai/dsh-session-persistence-jsonl'))
const flock = await import(pathToFileURL(fromStore.resolve('@deepseek-ai/node-addon-system/flock')).href)

const dir = mkdtempSync(join(tmpdir(), 'kode-native-deps-'))
const fd = openSync(join(dir, 'lock'), 'w')
try {
  await flock.tryLockExclusive(fd)
  console.log(`native addon ok: @deepseek-ai/node-addon-system-${process.platform}-${process.arch}`)
} catch (error) {
  console.error(`::error::Optional native dependencies are missing (${error.code ?? error.message}). Install with "npm ci --include=optional"; --omit=optional drops the ${process.platform}-${process.arch} flock binary that the session store needs.`)
  process.exitCode = 1
} finally {
  closeSync(fd)
  rmSync(dir, { recursive: true, force: true })
}
