/**
 * The bot home's single-source rule files: `AGENTS.md` carries the partner's
 * effective prompt inside a Kode-managed region and `CLAUDE.md` imports it
 * with `@AGENTS.md`. Text outside the markers belongs to the user and is kept;
 * unchanged files are never rewritten. Byte-for-byte the same format as
 * `crates/kode-bridge/src/messaging/bot_prompt.rs` so either side may refresh
 * the files without churn.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const PERSONA_BLOCK_START = '<!-- kode:bot-persona:start -->'
export const PERSONA_BLOCK_END = '<!-- kode:bot-persona:end -->'
const PERSONA_BLOCK_START_ESCAPED = '&lt;!-- kode:bot-persona:start --&gt;'
const PERSONA_BLOCK_END_ESCAPED = '&lt;!-- kode:bot-persona:end --&gt;'
const PERSONA_BLOCK_NOTE = '<!-- Kode 按伙伴配置自动生成，配置变更时会覆盖本区块；手写内容请放在区块之外。 -->'
const CLAUDE_IMPORT = '@AGENTS.md'

/** Agent families that load project rule files from their working folder
 *  (Claude via CLAUDE.md → @AGENTS.md, Codex and Cursor via AGENTS.md). Other
 *  Agents keep the persona in the first message. */
export const RULE_FILE_AGENT_TYPES = new Set(['claude', 'codex', 'cursor'])
export const rulesSupported = agent => RULE_FILE_AGENT_TYPES.has(agent?.type)

export function neutralizePersonaMarkers(text) {
  return String(text ?? '')
    .replaceAll(PERSONA_BLOCK_START, PERSONA_BLOCK_START_ESCAPED)
    .replaceAll(PERSONA_BLOCK_END, PERSONA_BLOCK_END_ESCAPED)
}

export const agentsBlock = prompt => `${PERSONA_BLOCK_START}\n${PERSONA_BLOCK_NOTE}\n${neutralizePersonaMarkers(prompt).trim()}\n${PERSONA_BLOCK_END}`
export const claudeBlock = () => `${PERSONA_BLOCK_START}\n${CLAUDE_IMPORT}\n${PERSONA_BLOCK_END}`

function managedRange(text) {
  const start = text.indexOf(PERSONA_BLOCK_START)
  if (start < 0) return null
  const end = text.indexOf(PERSONA_BLOCK_END, start)
  return end < 0 ? null : [start, end + PERSONA_BLOCK_END.length]
}

/** Replace the managed region, or put `block` before the user's own text. */
export function mergeManagedBlock(existing, block) {
  if (typeof existing !== 'string' || !existing.trim()) return `${block}\n`
  const range = managedRange(existing)
  return range ? existing.slice(0, range[0]) + block + existing.slice(range[1]) : `${block}\n\n${existing}`
}

/** `null` keeps a user's own CLAUDE.md that already imports @AGENTS.md. */
export function mergeClaudeMd(existing) {
  if (typeof existing === 'string' && !managedRange(existing) && existing.split(/\r?\n/).some(line => line.trim() === CLAUDE_IMPORT)) return null
  return mergeManagedBlock(existing, claudeBlock())
}

const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0

function assertStrictlyInsideHome(canonHome, candidateReal) {
  const rel = relative(canonHome, candidateReal)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || dirname(candidateReal) !== canonHome) {
    throw new Error(`Rule file path escapes botHome: ${candidateReal}`)
  }
}

async function verifyBotHomeDir(home) {
  if (typeof home !== 'string' || !home.trim()) throw new Error('Invalid botHome path')
  const homePath = resolve(home)
  const st = await lstat(homePath)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to access rule files in symlinked or non-directory botHome: ${homePath}`)
  }
  return { homePath, canonHome: await realpath(homePath) }
}

async function verifyParentInsideHome(canonHome, filePath) {
  const parent = dirname(filePath)
  const parentStat = await lstat(parent)
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Refusing symlinked or invalid rule file parent directory: ${parent}`)
  }
  const canonParent = await realpath(parent)
  if (canonParent !== canonHome) {
    throw new Error(`Rule file parent directory escapes botHome: ${canonParent}`)
  }
}

async function readSafeOptional(canonHome, filePath) {
  await verifyParentInsideHome(canonHome, filePath)
  const st = await lstat(filePath).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!st) return null
  if (st.isSymbolicLink()) throw new Error(`Refusing to read symlinked rule file: ${filePath}`)
  if (!st.isFile()) throw new Error(`Rule file path is not a regular file: ${filePath}`)
  const realFile = await realpath(filePath)
  assertStrictlyInsideHome(canonHome, realFile)
  const fh = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG)
  try {
    return await fh.readFile({ encoding: 'utf8' })
  } finally {
    await fh.close()
  }
}

async function writeSafeAtomic(canonHome, name, content) {
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new Error(`Invalid rule file name: ${name}`)
  }
  const destPath = join(canonHome, name)
  await verifyParentInsideHome(canonHome, destPath)
  const existingStat = await lstat(destPath).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existingStat) {
    if (existingStat.isSymbolicLink()) throw new Error(`Refusing to overwrite symlinked rule file: ${destPath}`)
    if (!existingStat.isFile()) throw new Error(`Rule file destination is not a regular file: ${destPath}`)
    assertStrictlyInsideHome(canonHome, await realpath(destPath))
  }
  const mode = existingStat ? (existingStat.mode & 0o777) || 0o644 : 0o644
  const tmpPath = join(canonHome, `.${name}.${randomBytes(8).toString('hex')}.tmp`)
  const fh = await open(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | NOFOLLOW_FLAG, mode)
  let closed = false
  try {
    await fh.writeFile(content, 'utf8')
    await fh.close()
    closed = true
    const preRenameStat = await lstat(destPath).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (preRenameStat && (preRenameStat.isSymbolicLink() || !preRenameStat.isFile())) {
      throw new Error(`Refusing to replace symlink or non-regular rule file: ${destPath}`)
    }
    await rename(tmpPath, destPath)
  } catch (error) {
    if (!closed) await fh.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

/** Write or refresh both files in `home`; reports which ones changed. */
export async function writeBotRuleFiles(home, prompt) {
  const { homePath, canonHome } = await verifyBotHomeDir(home)
  const agentsPath = join(homePath, 'AGENTS.md'), claudePath = join(homePath, 'CLAUDE.md')
  const [agents, claude] = await Promise.all([
    readSafeOptional(canonHome, agentsPath),
    readSafeOptional(canonHome, claudePath),
  ])
  const nextAgents = mergeManagedBlock(agents, agentsBlock(prompt))
  const agentsWritten = nextAgents !== agents
  if (agentsWritten) await writeSafeAtomic(canonHome, 'AGENTS.md', nextAgents)
  const nextClaude = mergeClaudeMd(claude)
  const claudeWritten = nextClaude !== null && nextClaude !== claude
  if (claudeWritten) await writeSafeAtomic(canonHome, 'CLAUDE.md', nextClaude)
  return { agents_written: agentsWritten, claude_written: claudeWritten, ready: true }
}

/** One short line that replaces the full persona in the first message when
 *  the session runs in the bot home and the rule files are in place. */
export function rulesPointer(bot) {
  return `你是 Kode 伙伴「${bot.name}」。请遵循本工作区 AGENTS.md（Claude 经 CLAUDE.md 引用）中定义的角色、口吻、职责与连接器说明。`
}

export const CONFIG_RELOAD_NOTICE = 'Kode 已更新这个伙伴的配置，并已重写本工作区的 AGENTS.md（CLAUDE.md 通过 @AGENTS.md 引用它）。请重新读取 AGENTS.md，以其中的角色、口吻、职责和连接器说明为准，覆盖之前的设定；继续保留此前对话与任务。只需简短确认，本轮不要改文件、执行写操作或对外发消息。'
