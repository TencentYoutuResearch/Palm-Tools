import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const evoSource = await readFile(new URL('../src/agent-client/pa-evolution-cards.js', import.meta.url), 'utf8')
const partnerSource = await readFile(new URL('../src/agent-client/pa-partner.js', import.meta.url), 'utf8')
const internalSource = await readFile(new URL('../src/agent-client/internal-messages.js', import.meta.url), 'utf8')
const agentClientSource = await readFile(new URL('../src/agent-client.js', import.meta.url), 'utf8')

const extractParse = new Function(
  'const PA_EVO_KINDS = new Set(["tune_delegation_role","tune_partner_config","create_partner","equip_partner","archive_partner","evolve_pa_sop","evolve_pa_dod"]);\n'
  + evoSource.slice(evoSource.indexOf('  function parsePaEvolutionProposal'), evoSource.indexOf('  function paEvoKindMeta'))
  + '\nreturn parsePaEvolutionProposal',
)
const parsePaEvolutionProposal = extractParse()

test('pa-evolution-cards.js is modularly included in agent-client.js with style installation', () => {
  assert.match(agentClientSource, /\/\/ @include pa-evolution-cards\.js/)
  assert.match(agentClientSource, /installPaEvolutionStyles\(ctx\)/)
  assert.match(evoSource, /--kode-pa-glass-card/)
  assert.match(evoSource, /\[data-kode-scene-motion\]/)
  assert.match(evoSource, /prefers-reduced-transparency: reduce/)
  assert.match(evoSource, /\.kode-pa-l3-redline/)
  assert.match(evoSource, /\.kode-pa-trial-strip/)
  assert.match(evoSource, /\.kode-pa-promo-micro/)
  assert.match(evoSource, /\.kode-pa-sys-capsule/)
  assert.match(evoSource, /\.kode-pa-lock-banner/)
})

test('parsePaEvolutionProposal parses all 6 evolution kinds and gates bypassPermissions as L3 redline', () => {
  const route = parsePaEvolutionProposal({
    id: 'prop-route',
    title: 'Switch frontend route',
    evidence: '2 consecutive timeouts',
    payload: { proposal: { risk: 'medium', evolution: { evolution_action: 'tune_delegation_role', role_id: 'frontend', model: 'gpt-6.3-astra' } } },
  })
  assert.equal(route.kind, 'tune_delegation_role')
  assert.equal(route.risk, 'l2')
  assert.equal(route.isL3, false)

  const elevate = parsePaEvolutionProposal({
    id: 'prop-l3',
    title: 'Elevate partner ceiling',
    evidence: 'Repeated prompts',
    payload: { proposal: { risk: 'high', evolution: { evolution_action: 'tune_partner_config', bot_id: 'bot_1', permission_ceiling: 'bypassPermissions' } } },
  })
  assert.equal(elevate.kind, 'tune_partner_config')
  assert.equal(elevate.risk, 'l3')
  assert.equal(elevate.isL3, true)

  for (const kind of ['create_partner', 'equip_partner', 'archive_partner', 'evolve_pa_sop', 'evolve_pa_dod']) {
    const item = parsePaEvolutionProposal({
      id: `prop-${kind}`,
      title: `Proposal ${kind}`,
      evidence: 'Evidence',
      payload: { proposal: { evolution: { evolution_action: kind } } },
    })
    assert.equal(item.kind, kind)
  }
})

test('PaPartnerBoard removes native select controls and renders glass KPI, device pills, quota bar and degraded badge', () => {
  assert.doesNotMatch(partnerSource, /h\('select'/, 'PaPartnerBoard must not render raw <select> elements')
  assert.match(partnerSource, /kode-pa-fleet-health/)
  assert.match(partnerSource, /kode-pa-board-toolbar/)
  assert.match(partnerSource, /kode-pa-device-pills/)
  assert.match(partnerSource, /kode-pa-fleet-grid/)
  assert.match(partnerSource, /kode-pa-av-halo/)
  assert.match(partnerSource, /quota_pressure/)
  assert.match(partnerSource, /raw\.degraded/)
  // Topbar left island keeps native Chat + Trajectory without cramming Partner Board into left island
  assert.match(partnerSource, /const tabs = \[\{ id: 'chat', label: kodeT\('对话'\) \}\]/)
  assert.doesNotMatch(partnerSource, /tabs\.push\([^)]*id:\s*'board'/)
})

test('PaSystemEvent upgrades to expandable kode-pa-sys-capsule with semantic dot and telemetry grid', () => {
  assert.match(internalSource, /className: 'kode-pa-sys-capsule'/)
  assert.match(internalSource, /kode-pa-sys-dot/)
  assert.match(internalSource, /kode-pa-sys-meta/)
  assert.match(internalSource, /wake_degradation/)
})
