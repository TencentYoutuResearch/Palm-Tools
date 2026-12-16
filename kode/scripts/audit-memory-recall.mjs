// Offline diagnostic. Use the repository fixtures and real stdio/hook entry points.
// Each row gets a fresh hook identity and DSH seen set. MCP searches share a
// warm sidecar within each group. No personal vault, remote service or model.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { extractTaskKeywords, maybeAutoRecall } from '../integrations/dsh/src/memory-keywords.js'

const kode = fileURLToPath(new URL('../', import.meta.url))
const bin = resolve(process.argv[2] ?? join(kode, 'target', 'debug'))
const tokenizer = process.env.AUDIT_TIKTOKEN_PYTHON
const exe = name => join(bin, name + (process.platform === 'win32' ? '.exe' : ''))
const fixtures = name => readFileSync(join(kode, 'crates/kode-memory/tests/baseline', name + '.jsonl'), 'utf8')
  .split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('//')).map(s => JSON.parse(s))
const prefix = '今天我们在排查线上用户有时出现的一些偶现问题，经过很多次重复尝试之后，发现只有使用四个或更多连续页面时，才能够观察到这种情况，能帮忙定位下 '
const missing = [
  'QuartzDB 备份的索引迁移失败如何回滚', 'NebulaPay 的支付鉴权用哪种认证', 'MagentaBus 怎么配置消息重试',
  'LimeCloud 的构建缓存怎么清理', 'AsterSearch 如何提升文档搜索召回', 'PeachIDE 的终端启动报错',
  'OceanChat 如何同步群组讨论记录', 'AmberKit 的后端怎么配置环境变量', 'CloudHarp 会话的默认超时时间',
  'BlueLeaf 的测试构建失败如何排查', 'MangoPty 的工作树如何删除', 'GraphCove 快照恢复时间是多少',
  'CobaltVideo 的推送服务如何去重', 'GlacierGo 的启动路径怎么设置', 'RubyGemStore 的支付回调地址',
  'PlanetFarm 零命中原因', 'XaeronOS 的配置文件路径', 'AuroraBus 的隔离模式',
  'AltairChat 多语言会话怎么迁移', 'CyanVault 的记忆索引用什么版本',
]
const short = '行 好的 ok 是 好 嗯 继续 可以 谢谢 收到 没问题 了解 确认 同意 好吧 继续吧 都行 下一步 明白 继续执行'.split(' ')
const groups = {
  baseline: fixtures('queries'),
  mixed: fixtures('real_world_queries'),
  prefixed: fixtures('queries').map(row => ({ ...row, query: prefix + row.query })),
  absent: fixtures('no_answer'),
  unknownProduct: missing.map(query => ({ query })),
  acknowledgement: short.map(query => ({ query })),
}

const tmp = mkdtempSync(join(tmpdir(), 'kode-memory-audit-'))
const cwd = join(tmp, 'kode')
const root = join(tmp, 'scratch')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('KODE_'))),
  HOME: tmp, USERPROFILE: tmp, KODE_MEMORY_ROOT: root, KODE_MEMORY_CWD: cwd,
  KODE_SESSION_ID: 'audit', KODE_MEMORY_SESSION: 'audit', KODE_HOST: '1',
  KODE_BACKEND_KEY: 'codex', KODE_MEMORY_ENABLED: '1', KODE_MEMORY_AUTO_RECALL_GIT: '0',
}
const run = (name, args, input = '', overrides = {}) => execFileSync(exe(name), args, {
  cwd, input, env: { ...env, ...overrides }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  timeout: 60_000, stdio: ['pipe', 'pipe', 'inherit'],
})

// Submit a batch to one warm server. Keep only metrics in the printed result.
function calls(requests) {
  const messages = requests.map(([name, args], id) => ({
    jsonrpc: '2.0', id: id + 1, method: 'tools/call', params: { name, arguments: args },
  }))
  const initialize = { jsonrpc: '2.0', id: 0, method: 'initialize', params: {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'recall-audit', version: '1' },
  } }
  const batch = [initialize, { jsonrpc: '2.0', method: 'notifications/initialized' }, ...messages]
  const lines = run('kode-memory-mcp', [], batch.map(m => JSON.stringify(m)).join('\n') + '\n')
    .trim().split(/\r?\n/)
  assert.ok(JSON.parse(lines.shift()).result?.capabilities?.tools)
  assert.equal(lines.length, requests.length)
  return lines.map((line, i) => {
    const { id, result, error } = JSON.parse(line)
    assert.equal(id, i + 1)
    if (error || result.isError) throw new Error(JSON.stringify(error ?? result))
    return result.content[0].text
  })
}

// Optional. The tokenizer receives only synthetic fixture text. Count rendered
// tool content and injected blocks separately from protocol and agent overhead.
function tokenStats(samples) {
  const program = `
import json, math, statistics, sys, tiktoken
enc = tiktoken.get_encoding("o200k_base")
rows = json.load(sys.stdin)
result = {}
for key in rows[0]:
    sizes = sorted(len(enc.encode(row[key], disallowed_special=())) for row in rows)
    result[key] = {"mean": round(statistics.mean(sizes), 1), "p95": sizes[math.ceil(len(sizes)*.95)-1]}
print(json.dumps(result))
`
  return JSON.parse(execFileSync(tokenizer, ['-c', program], {
    input: JSON.stringify(samples), encoding: 'utf8', timeout: 60_000,
  }))
}

function seedIds() {
  run('kode-memory', ['--root', root, 'init', '--with-baseline'])
  const db = new DatabaseSync(join(root, '.kode', 'index.sqlite'), { readOnly: true })
  try {
    const lookup = db.prepare('SELECT id FROM facts WHERE scope = ? AND body = ?')
    return new Map(fixtures('seeds').map(f => [f.id, lookup.get(f.scope, f.body).id]))
  } finally {
    db.close()
  }
}

async function measure(name, rows, ids) {
  const inputs = rows.map(({ query, expected_id }) => {
    const target = ids.get(expected_id)
    if (expected_id) assert.ok(target, expected_id)
    return { query, target, keywords: extractTaskKeywords(query) }
  })
  const results = calls(inputs.flatMap(({ query, keywords }) => [
    ['memory_search', { query, top_k: 5 }],
    ['memory_search', { query: keywords ?? query, top_k: 5 }],
    ['memory_context', { query: keywords, limit: 6 }],
    ['memory_search', { query: keywords ?? query, top_k: 6, preload: true }],
    ['memory_search', { query }],
    ['memory_search', { query, compact: true }],
    ['memory_search', { query, compact: true, top_k: 5 }],
  ]))
  const samples = []
  const labelled = inputs.every(row => row.target)
  const totals = { n: rows.length, empty: 0, dshEmpty: 0, hookTurns: 0, dshTurns: 0,
    dshLines: 0, repeatedFromContext: 0, fullyRepeatedTurns: 0, repeatPushTurns: 0 }
  if (labelled) Object.assign(totals, { top1: 0, top5: 0, dshTop5: 0, hookTarget: 0, dshTarget: 0, dshWithContext: 0 })
  for (const [i, { query, target, keywords }] of inputs.entries()) {
    const batch = results.slice(i * 7, i * 7 + 7)
    const [raw, byKeyword, context, preload, full, compact, compact5] = batch.map(s => JSON.parse(s))
    const [extracted, candidates] = keywords ? [byKeyword, preload] : [[], []]
    assert.deepEqual(compact.map(h => h.id), full.map(h => h.id))
    assert.deepEqual(compact5.map(h => h.id), raw.map(h => h.id))
    assert.equal(context.scope, 'project:kode')
    const sid = name + '-' + i
    const msg = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd, prompt: query })
    const output = run('kode-memory', ['codex-hook'], msg, { KODE_SESSION_ID: sid, KODE_MEMORY_SESSION: sid })
    const hook = output.trim() ? JSON.parse(output).hookSpecificOutput.additionalContext : ''
    const seen = new Set(context.hits.map(h => h.id))
    const push = () => maybeAutoRecall({
      agent: { ctx: { tools: {} } }, signal: new AbortController().signal, query: keywords, seen,
      execute: async () => ({ content: [{ type: 'text', text: JSON.stringify({ hits: candidates }) }] }),
    })
    const first = (await push())?.text ?? ''
    const second = (await push())?.text ?? ''
    assert.ok(Buffer.byteLength(hook) <= 900 && Buffer.byteLength(first) <= 900)
    assert.equal(second, '')
    samples.push({
      search: batch[4], compact5: batch[6], compact10: batch[5],
      context: batch[2], hook, dshPush: first,
    })
    const lines = candidates.filter(h => first.includes(h.id))
    const repeats = lines.filter(h => context.hits.some(c => c.id === h.id))
    assert.equal(repeats.length, 0)
    totals.empty += Number(!raw.length)
    totals.dshEmpty += Number(!extracted.length)
    totals.hookTurns += Number(Boolean(hook))
    totals.dshTurns += Number(Boolean(first))
    totals.dshLines += lines.length
    totals.repeatedFromContext += repeats.length
    totals.fullyRepeatedTurns += Number(lines.length > 0 && repeats.length === lines.length)
    totals.repeatPushTurns += Number(Boolean(second))
    if (target) {
      totals.top1 += Number(raw[0]?.id === target)
      totals.top5 += Number(raw.some(h => h.id === target))
      totals.dshTop5 += Number(extracted.some(h => h.id === target))
      totals.hookTarget += Number(hook.includes(target))
      totals.dshTarget += Number(first.includes(target))
      totals.dshWithContext += Number(first.includes(target) || context.hits.some(h => h.id === target))
    }
  }
  if (tokenizer) totals.tokens = tokenStats(samples)
  return totals
}

try {
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const ids = seedIds()
  for (const [group, rows] of Object.entries(groups)) {
    console.log(JSON.stringify({ group, ...await measure(group, rows, ids) }))
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
