/**
 * Offline fallback for SpecOps runs started without a Kode bridge
 * (standalone CLI, unit tests). The bridge is the only lifecycle owner when it
 * is configured (see docs/arch/worktree-lifecycle.md §9); this file is the
 * ratchet whitelist escape hatch for environments that cannot reach it.
 */
import { execFile as execFileCallback } from 'node:child_process'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)

export async function createLocalWorktree(workspace: string, worktreePath: string, branch: string, baseCommit: string): Promise<void> {
  await execFile('git', ['-C', workspace, 'worktree', 'add', '-b', branch, worktreePath, baseCommit])
}

export async function removeLocalWorktree(workspace: string, worktreePath: string, branch: string): Promise<void> {
  await execFile('git', ['-C', workspace, 'worktree', 'remove', '--force', worktreePath])
  await rm(path.dirname(worktreePath), { recursive: false, force: true }).catch(() => undefined)
  // Best-effort: the branch may not have been merged if a Run was cancelled.
  if (branch) {
    await execFile('git', ['-C', workspace, 'branch', '-D', branch]).catch(() => undefined)
  }
}
