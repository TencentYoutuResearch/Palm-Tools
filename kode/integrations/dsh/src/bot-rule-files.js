/**
 * The bot home's single-source rule files: `AGENTS.md` carries the partner's
 * effective prompt inside a Kode-managed region and `CLAUDE.md` imports it
 * with `@AGENTS.md`. Text outside the markers belongs to the user and is kept;
 * unchanged files are never rewritten. Byte-for-byte the same format as
 * `crates/kode-bridge/src/messaging/bot_prompt.rs` so either side may refresh
 * the files without churn.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const PERSONA_BLOCK_START = '<!-- kode:bot-persona:start -->'
export const PERSONA_BLOCK_END = '<!-- kode:bot-persona:end -->'
const PERSONA_BLOCK_NOTE = '<!-- Kode 按伙伴配置自动生成，配置变更时会覆盖本区块；手写内容请放在区块之外。 -->'
const CLAUDE_IMPORT = '@AGENTS.md'

/** Agent families that load project rule files from their working folder
 *  (Claude via CLAUDE.md → @AGENTS.md, Codex and Cursor via AGENTS.md). Other
 *  Agents keep the persona in the first message. */
export const RULE_FILE_AGENT_TYPES = new Set(['claude', 'codex', 'cursor'])
export const rulesSupported = agent => RULE_FILE_AGENT_TYPES.has(agent?.type)

export const agentsBlock = prompt => `${PERSONA_BLOCK_START}\n${PERSONA_BLOCK_NOTE}\n${String(prompt ?? '').trim()}\n${PERSONA_BLOCK_END}`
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

const readOptional = path => readFile(path, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null
  throw error
})

/** Write or refresh both files in `home`; reports which ones changed. */
export async function writeBotRuleFiles(home, prompt) {
  const agentsPath = join(home, 'AGENTS.md'), claudePath = join(home, 'CLAUDE.md')
  const [agents, claude] = await Promise.all([readOptional(agentsPath), readOptional(claudePath)])
  const nextAgents = mergeManagedBlock(agents, agentsBlock(prompt))
  const agentsWritten = nextAgents !== agents
  if (agentsWritten) await writeFile(agentsPath, nextAgents)
  const nextClaude = mergeClaudeMd(claude)
  const claudeWritten = nextClaude !== null && nextClaude !== claude
  if (claudeWritten) await writeFile(claudePath, nextClaude)
  return { agents_written: agentsWritten, claude_written: claudeWritten, ready: true }
}

/** One short line that replaces the full persona in the first message when
 *  the session runs in the bot home and the rule files are in place. */
export function rulesPointer(bot) {
  return `你是 Kode 伙伴「${bot.name}」。请遵循本工作区 AGENTS.md（Claude 经 CLAUDE.md 引用）中定义的角色、口吻、职责与连接器说明。`
}

export const CONFIG_RELOAD_NOTICE = 'Kode 已更新这个伙伴的配置，并已重写本工作区的 AGENTS.md（CLAUDE.md 通过 @AGENTS.md 引用它）。请重新读取 AGENTS.md，以其中的角色、口吻、职责和连接器说明为准，覆盖之前的设定；继续保留此前对话与任务。只需简短确认，本轮不要改文件、执行写操作或对外发消息。'
