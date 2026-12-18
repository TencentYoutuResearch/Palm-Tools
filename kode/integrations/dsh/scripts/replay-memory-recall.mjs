// Offline: node scripts/replay-memory-recall.mjs < fixtures.jsonl
// Each row has a group and one or more turns {text, relay, bootstrap, hits}.
// Only the last turn counts. Earlier turns seed the same thread's seen set.
// For live local evaluation import replay() and supply a read-only MCP adapter.
// Never print task bodies, retrieved text, paths, IDs or individual responses.
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import * as keywords from '../src/memory-keywords.js'

const recorded = async (turn, name) => ({ hits: name === 'memory_context' ? turn.bootstrap : turn.hits })

export async function replay(rows, call = recorded, api = keywords, inspect) {
  const groups = new Map()
  for await (const { group, turns } of rows) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(group) || !Array.isArray(turns) || !turns.length) throw Error('Invalid replay case')
    const seen = new Set()
    for (const [index, turn] of turns.entries()) {
      const start = performance.now()
      const query = api.extractTaskKeywords(turn.text)
      const currentPath = turn.current_path ?? api.inferCurrentPath([{ content: [{ type: 'text', text: turn.text }] }], turn.cwd)
      const args = { query, ...(currentPath ? { current_path: currentPath } : {}) }
      const first = index === 0
      const snapshot = first ? await call(turn, 'memory_context', { ...args, limit: 6 }) : { hits: [] }
      const boot = (snapshot.hits ?? []).slice(0, 6)
      const bootstrapIds = new Set(boot.map(hit => hit.id))
      for (const id of bootstrapIds) seen.add(id)
      let reason = 'no_task', hits = [], failure
      const block = query && await api.maybeAutoRecall({
        agent: { ctx: { tools: {} } }, seen, query, currentPath, bootstrapIds,
        title: api.relayTitle?.(turn.text),
        relay: turn.relay ?? /^Kode session message\s+/i.test(turn.text),
        onReason: value => { reason = value },
        execute: async (_, request) => {
          try {
            const result = await call(turn, request.name, request.arguments)
            hits = result.hits
            return { content: [{ type: 'text', text: JSON.stringify(result) }] }
          } catch (error) {
            failure = error
            throw error
          }
        },
      })
      if (failure) throw failure
      if (index !== turns.length - 1) continue
      const elapsed = performance.now() - start
      const ids = new Set(Array.from(block?.text.matchAll(/^- \[([^\]]+)\]/gm) ?? [], match => match[1]))
      const emitted = hits.filter(hit => ids.has(hit.id))
      inspect?.({ turn, boot, emitted, reason, elapsed })
      const summary = groups.get(group) ?? { n: 0, first: 0, covered: 0, injected: 0, items: 0, reasons: {}, ms: [] }
      groups.set(group, summary)
      summary.n++
      summary.first += Number(first)
      summary.covered += Number(Boolean(boot.length || block))
      summary.injected += Number(Boolean(block))
      summary.items += emitted.length
      summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1
      summary.ms.push(elapsed)
    }
  }
  for (const summary of groups.values()) {
    const times = summary.ms.sort((a, b) => a - b)
    summary.p95_ms = Number(times[Math.ceil(0.95 * times.length) - 1].toFixed(2))
    delete summary.ms
  }
  return Object.fromEntries(groups)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  async function* fixtures() {
    for await (const line of createInterface({ input: process.stdin })) {
      if (line.trim()) yield JSON.parse(line)
    }
  }
  try { console.log(JSON.stringify(await replay(fixtures()))) }
  catch { console.error('Invalid replay input or failed lookup'); process.exitCode = 1 }
}
