import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validate } from './validate.mjs';
import { compactSessionCatalog } from '../integrations/dsh/src/session-search.js';

const role = { id: 'review', name: 'Review', description: 'Review changes', profileId: 'agent', enabled: true };
const node = { node_id: 'desk', display_name: 'Desktop', is_local: true, online: true };
const addr = { node_id: 'desk', session_id: 'session' };
const message = { id: 'msg', source: addr, target: addr, content: 'Review this', idempotency_key: 'key',
  created_at: 10, expires_at: 20, status: 'received', in_reply_to: null };
const fact = { id: 'fact', author: 'agent', scope: 'project:Example', created: '2026-07-01T00:00:00Z' };
const catalog = { workspaces: [], agentConfigurations: [], delegationRoles: [
  { id: role.id, name: role.name, description: role.description, profileId: role.profileId, agent: 'Fixture' },
] };
const evaluation = { role_key: 'review', agent: '', model: '', repo_slug: '', total_runs: 1,
  completed: 0, blocked_or_failed: 0, active: 1, rework_count: 0, avg_duration_ms: 0,
  median_duration_ms: 0, success_rate: 0, last_outcome: 'active', last_updated_ms: 10, health_status: 'cold' };

for (const [name, legacy, current, invalid] of [
  ['sessions-list-catalog', catalog, { ...catalog, delegationEnabled: true }, { ...catalog, workspaces: null }],
  ['nodes-list', { nodes: [node] }, { nodes: [{ ...node, canonical_node_id: 'canonical', node_aliases: ['old'],
    capabilities: ['git'], os_arch: 'macos-arm64', repos: ['example/repo'], fencing_epoch: 10 }] }, { nodes: [{}] }],
  ['delegation-roles', [role], [{ ...role, permissionCeiling: 'plan', readOnly: true, maxDepth: 1, maxChildren: 64 }], [{ ...role, maxChildren: 65 }]],
  ['sessions-send', message, { ...message, relation: 'peer_request', interrupt: false }, { ...message, relation: 'peer' }],
  ['memory-fact', fact, { ...fact, host_local: true, verified_by: ['test/example.mjs'] }, { ...fact, host_local: 'true' }],
  ['evolution-roles', [], [evaluation], [{ ...evaluation, health_status: 'unknown' }]],
]) {
  test(`${name} accepts current and legacy shapes and rejects invalid fields`, () => {
    assert.equal(validate(name, legacy), legacy);
    assert.equal(validate(name, current), current);
    assert.throws(() => validate(name, invalid));
  });
}

test('catalog compaction and exact UTF-8 budget', () => {
  const large = { ...catalog, delegationRoles: Array.from({ length: 64 }, (_, index) =>
    ({ ...role, id: `review-${index}`, description: '评'.repeat(400) })) };
  assert.throws(() => validate('sessions-list-catalog', large), /10[0-9]+ UTF-8/);
  const compact = compactSessionCatalog(large);
  assert.equal(compact.catalogTruncated, true);
  validate('sessions-list-catalog', compact);
  const boundary = { ...catalog, extra: '' };
  boundary.extra = 'a'.repeat(9_999 - Buffer.byteLength(JSON.stringify(boundary)));
  validate('sessions-list-catalog', boundary);
  boundary.extra += 'a';
  assert.throws(() => validate('sessions-list-catalog', boundary), /UTF-8/);
  boundary.extra = boundary.extra.slice(2) + '评';
  assert.throws(() => validate('sessions-list-catalog', boundary), /UTF-8/);
});

test('seeded additive compatibility and lossless numeric and nested boundaries', () => {
  let seed = 0x5eed;
  for (let index = 0; index < 256; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const legacy = { nodes: [{ ...node, extra: { seed, allowed: [null, true, '旧版'] } }] };
    validate('nodes-list', legacy);
    const invalidValues = [undefined, Array(1), NaN, Infinity, -0, 2n, 2 ** 53, new Date(0)];
    for (const value of invalidValues) {
      assert.throws(() => validate('nodes-list', { nodes: [{ ...node, extra: { nested: [value] } }] }));
    }
    validate('nodes-list', { nodes: [{ ...node, fencing_epoch: seed }] });
    for (const fencing_epoch of [null, -seed - 1, seed + 0.5, 2 ** 53]) {
      assert.throws(() => validate('nodes-list', { nodes: [{ ...node, fencing_epoch }] }));
    }
    assert.throws(() => validate('delegation-roles', [{ ...role, maxDepth: 9 + seed % 100 }]));
    assert.throws(() => validate('sessions-send', { ...message, relation: `other-${seed}` }));
  }
});

test('lossless check rejects accessors, symbol keys, hidden properties, cycles and array extras', () => {
  const cycle = {};
  cycle.self = cycle;
  for (const extra of [
    cycle, { [Symbol()]: 1 }, { get x() { throw new Error('should not run'); } },
    Object.defineProperty({}, 'hidden', { value: 1 }), Object.assign([1], { extra: 2 }),
  ]) assert.throws(() => validate('memory-fact', { ...fact, extra }), /JSON/);
});
