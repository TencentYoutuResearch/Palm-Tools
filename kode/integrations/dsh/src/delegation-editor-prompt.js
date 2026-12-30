import { readFile } from 'node:fs/promises'
import { summarizeBotDelegation } from './session-search.js'

export const DELEGATION_EDITOR_SKILL = new URL('../assets/skills/kode-delegation-editor/SKILL.md', import.meta.url)

/** First message of a 对话配置职责 conversation: the delegation editor skill and
 *  the authoritative profiles, bots and current roles on this Host. */
export async function delegationEditorPrompt({ profiles = [], bots = [], roles = [], revision = 0 } = {}) {
  const skill = await readFile(DELEGATION_EDITOR_SKILL, 'utf8')
  const context = {
    revision,
    profiles: profiles.map(row => ({
      profileId: row.id,
      name: row.name,
      type: row.type,
      ...(row.defaultModel ? { defaultModel: row.defaultModel } : {}),
    })),
    bots: bots.map(row => ({
      botId: row.id,
      name: row.name,
      ...(row.tagline ? { tagline: row.tagline } : {}),
      available: !(row.archived === true || row.disabled === true || row.deleted === true || row.unavailable === true),
      delegation: summarizeBotDelegation(row.delegation),
    })),
    roles,
  }
  const opening = '我想通过对话配置或调整全局或单个伙伴的委派职责配置，请先简述现有配置概况，再帮我整理变更提案。'
  return `${skill.replace(/^---[\s\S]*?---\s*/, '')}\n\n## 上下文\n\n\`\`\`json\n${JSON.stringify(context, null, 2)}\n\`\`\`\n\n${opening}`
}
