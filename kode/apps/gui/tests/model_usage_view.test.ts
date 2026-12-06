import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildHeatmapDays,
  compactQuotaLabel,
  filterRowsAndTotals,
  formatCompactReset,
  formatQuotaCredits,
  formatQuotaMeta,
  formatResetCountdown,
  quotaSeverity,
} from '../src/lib/model_usage_view.ts'

test('backend daily filter and reset boundaries', () => {
  const days = buildHeatmapDays([{ date: '2026-12-06', total_tokens: 100, by_backend: { codex: 25 } }], undefined, 'codex')
  assert.equal(days.length, 84)
  assert.equal(days.at(-1)?.total_tokens, 25)
  assert.equal(quotaSeverity(85), 'crit')
  assert.equal(formatResetCountdown(120000, 0), '2m')
  assert.equal(formatResetCountdown(0, 1000, 0), '')
  assert.equal(formatResetCountdown(0, 1000, 25), 'soon')
  assert.equal(formatCompactReset(6 * 86400_000 + 7 * 3600_000, 0, 9), '6d7h')
  assert.equal(filterRowsAndTotals([], null).totals.requests, 0)
})

test('compact quota labels, credits, and metadata stay short and readable', () => {
  assert.equal(compactQuotaLabel('antigravity', 'Gemini Models', 'Weekly Limit Remaining'), 'Gem 7d')
  assert.equal(compactQuotaLabel('antigravity', 'Gemini Models', 'Five Hour Limit Remaining'), 'Gem 5h')
  assert.equal(compactQuotaLabel('antigravity', 'Claude and GPT models', 'Weekly Limit Remaining'), 'C/GPT 7d')
  assert.equal(compactQuotaLabel('codex', 'codex', 'Weekly'), 'Weekly')
  assert.equal(compactQuotaLabel('copilot', null, 'premium interactions'), 'Premium')
  assert.equal(formatQuotaCredits({ unlimited: false, balance: '62178.7230380000' }), '62.2k cr')
  assert.equal(
    formatQuotaMeta({
      backend: 'codex',
      source: 'local',
      plan: 'pro',
      status: 'ok',
      method: 'rpc',
      windows: [],
      credits: { unlimited: false, balance: '62178.7230380000' },
      updated_at_ms: 0,
    }),
    'Pro · 62.2k cr',
  )
})
