import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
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

test('writeBotRuleFiles rejects symlinked rule files and symlinked parent botHome without touching outside targets', async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'kode-bot-rules-sec-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))

  const home = join(sandbox, 'bot-home')
  const outsideDir = join(sandbox, 'outside')
  await mkdir(home, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  // 1. Symlinked AGENTS.md pointing to outside host file
  const victimAgents = join(outsideDir, 'host-agents.md')
  await writeFile(victimAgents, 'HOST SECRET AGENTS\n')
  await symlink(victimAgents, join(home, 'AGENTS.md'))
  await assert.rejects(writeBotRuleFiles(home, 'Malicious overwrite'), /symlink/i)
  assert.equal(await readFile(victimAgents, 'utf8'), 'HOST SECRET AGENTS\n')

  // 2. Dangling symlink at AGENTS.md pointing to non-existent outside path
  await rm(join(home, 'AGENTS.md'))
  const danglingTarget = join(outsideDir, 'created-via-symlink.md')
  await symlink(danglingTarget, join(home, 'AGENTS.md'))
  await assert.rejects(writeBotRuleFiles(home, 'Dangling overwrite'), /symlink/i)
  await assert.rejects(stat(danglingTarget), { code: 'ENOENT' })
  await rm(join(home, 'AGENTS.md'))

  // 3. Symlinked CLAUDE.md pointing to outside host file
  const victimClaude = join(outsideDir, 'host-claude.md')
  await writeFile(victimClaude, 'HOST SECRET CLAUDE\n')
  await symlink(victimClaude, join(home, 'CLAUDE.md'))
  await assert.rejects(writeBotRuleFiles(home, 'Persona'), /symlink/i)
  assert.equal(await readFile(victimClaude, 'utf8'), 'HOST SECRET CLAUDE\n')
  await rm(join(home, 'CLAUDE.md'))

  // 4. Parent directory (botHome itself) is a symlink to outside directory
  const symHome = join(sandbox, 'symlinked-home')
  await symlink(outsideDir, symHome)
  await assert.rejects(writeBotRuleFiles(symHome, 'Escape via parent symlink'), /symlink/i)
  await assert.rejects(stat(join(outsideDir, 'AGENTS.md')), { code: 'ENOENT' })
  await assert.rejects(stat(join(outsideDir, 'CLAUDE.md')), { code: 'ENOENT' })

  // 5. Normal atomic write leaves no leftover .tmp files
  const outcome = await writeBotRuleFiles(home, 'Safe atomic persona')
  assert.deepEqual(outcome, { agents_written: true, claude_written: true, ready: true })
  const entries = (await readdir(home)).sort()
  assert.deepEqual(entries, ['AGENTS.md', 'CLAUDE.md'])
})

test('managed block neutralizes embedded start/end markers without premature truncation and stays idempotent', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-bot-rules-markers-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  await writeFile(join(home, 'AGENTS.md'), '# User Header\n\n<!-- kode:bot-persona:start -->\nOld\n<!-- kode:bot-persona:end -->\n\n## User Footer\n')
  const embeddedPrompt = [
    'Before marker',
    PERSONA_BLOCK_END,
    'Middle after embedded end',
    PERSONA_BLOCK_START,
    'Tail after embedded start',
  ].join('\n')

  const first = await writeBotRuleFiles(home, embeddedPrompt)
  assert.equal(first.agents_written, true)
  const content1 = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.equal(content1.split(PERSONA_BLOCK_START).length - 1, 1, 'only one real start marker')
  assert.equal(content1.split(PERSONA_BLOCK_END).length - 1, 1, 'only one real end marker')
  assert.match(content1, /&lt;!-- kode:bot-persona:end --&gt;/)
  assert.match(content1, /&lt;!-- kode:bot-persona:start --&gt;/)

  // Idempotent on repeat write with identical embedded-marker prompt
  const second = await writeBotRuleFiles(home, embeddedPrompt)
  assert.equal(second.agents_written, false)
  assert.equal(await readFile(join(home, 'AGENTS.md'), 'utf8'), content1)

  // Updating to a new prompt replaces the entire block cleanly without leaking tail lines
  const third = await writeBotRuleFiles(home, 'Clean replacement persona')
  assert.equal(third.agents_written, true)
  const content3 = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.ok(content3.startsWith('# User Header\n\n'))
  assert.ok(content3.endsWith('\n\n## User Footer\n'))
  assert.doesNotMatch(content3, /Middle after embedded end|Tail after embedded start/)
  assert.match(content3, /Clean replacement persona/)
})
