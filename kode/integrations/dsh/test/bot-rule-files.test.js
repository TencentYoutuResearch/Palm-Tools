import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PERSONA_BLOCK_END, PERSONA_BLOCK_START, agentsBlock, claudeBlock, mergeClaudeMd, mergeManagedBlock, rulesSupported, writeBotRuleFiles } from '../src/bot-rule-files.js'

test('the managed blocks match the Rust format byte for byte', () => {
  // Keep in sync with crates/kode-bridge/src/messaging/bot_prompt.rs.
  assert.equal(PERSONA_BLOCK_START, '<!-- kode:bot-persona:start -->')
  assert.equal(PERSONA_BLOCK_END, '<!-- kode:bot-persona:end -->')
  assert.equal(claudeBlock(), '<!-- kode:bot-persona:start -->\n@AGENTS.md\n<!-- kode:bot-persona:end -->')
  assert.equal(agentsBlock('  P\n'), '<!-- kode:bot-persona:start -->\n<!-- Kode 按伙伴配置自动生成，配置变更时会覆盖本区块；手写内容请放在区块之外。 -->\nP\n<!-- kode:bot-persona:end -->')
})

test('rule files are written once, keep handwritten text and skip unchanged writes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-bot-rules-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const persona = '<kode-agent-persona name="Kit">\nReview.\n</kode-agent-persona>'
  assert.deepEqual(await writeBotRuleFiles(home, persona), { agents_written: true, claude_written: true, ready: true })
  const agents = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.equal(agents, `${agentsBlock(persona)}\n`)
  assert.equal(await readFile(join(home, 'CLAUDE.md'), 'utf8'), `${claudeBlock()}\n`)

  const before = [(await stat(join(home, 'AGENTS.md'))).mtimeMs, (await stat(join(home, 'CLAUDE.md'))).mtimeMs]
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(await writeBotRuleFiles(home, `${persona}\n`), { agents_written: false, claude_written: false, ready: true })
  assert.deepEqual([(await stat(join(home, 'AGENTS.md'))).mtimeMs, (await stat(join(home, 'CLAUDE.md'))).mtimeMs], before, 'no mtime churn')

  await writeFile(join(home, 'AGENTS.md'), `# My notes\n\n${agents.trimEnd()}\n\n## Keep me\n- user rule\n`)
  const changed = await writeBotRuleFiles(home, 'New persona')
  assert.equal(changed.agents_written, true)
  assert.equal(changed.claude_written, false)
  const next = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.ok(next.startsWith('# My notes\n\n') && next.endsWith('\n\n## Keep me\n- user rule\n'), next)
  assert.match(next, /New persona/)
  assert.doesNotMatch(next, /Review\./)
  assert.equal(next.split(PERSONA_BLOCK_START).length, 2)
})

test('existing user files are respected', async t => {
  assert.equal(mergeManagedBlock('Project rules\n', agentsBlock('P')), `${agentsBlock('P')}\n\nProject rules\n`)
  const merged = mergeManagedBlock('Project rules\n', agentsBlock('P'))
  assert.equal(mergeManagedBlock(merged, agentsBlock('P')), merged, 'idempotent')
  assert.equal(mergeClaudeMd('# Mine\r\n@AGENTS.md\r\n'), null, 'a CLAUDE.md that already imports AGENTS.md is left alone')
  assert.equal(mergeClaudeMd('# Mine\n'), `${claudeBlock()}\n\n# Mine\n`)
  const managed = `intro\n${claudeBlock()}\noutro\n`
  assert.equal(mergeClaudeMd(managed), managed)
  const dangling = `${PERSONA_BLOCK_START}\nhalf`
  assert.ok(mergeManagedBlock(dangling, agentsBlock('P')).endsWith(dangling), 'a dangling marker is not a block')

  const home = await mkdtemp(join(tmpdir(), 'kode-bot-rules-user-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'CLAUDE.md'), 'My Claude rules\n@AGENTS.md\n')
  assert.deepEqual(await writeBotRuleFiles(home, 'P'), { agents_written: true, claude_written: false, ready: true })
  assert.equal(await readFile(join(home, 'CLAUDE.md'), 'utf8'), 'My Claude rules\n@AGENTS.md\n')
})

test('only Agents that load project rule files drop the inline persona', () => {
  assert.deepEqual(['claude', 'codex', 'cursor', 'codebuddy', 'antigravity', undefined].map(type => rulesSupported(type && { type })), [true, true, true, false, false, false])
})
