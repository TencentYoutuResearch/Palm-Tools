import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactSessionCatalog } from '../integrations/dsh/src/session-search.js';
import { requestedInterrupt, validate, validateAdditive } from './validate.mjs';

const role = { id: 'review', name: 'Reviewer', description: 'Review changes', profileId: 'agent-a' };
const node = {
  node_id: 'desk', display_name: 'Desktop', is_local: true, online: true,
  preferred_transport: 'local', transports: {}, sources: ['local'],
};
const fact = { id: 'fact-a', author: 'agent-a', scope: 'project:example', created: '2026-12-20T00:00:00Z' };
const message = { id: 'msg-a', content: 'Review the changes' };
const catalog = {
  hosts: [], workspaces: [], agentConfigurations: [], delegationRoles: [],
  sessionNaming: { maxWords: 4, prompt: 'Name the session' },
};
const evaluation = {
  role_key: 'review', agent: 'codex', model: 'example', repo_slug: 'example/repo', last_outcome: 'completed',
  total_runs: 1, completed: 1, blocked_or_failed: 0, active: 0, rework_count: 0,
  last_updated_ms: 1, avg_duration_ms: 10.5, median_duration_ms: 10.5, success_rate: 1, health_status: 'healthy',
};

for (const [name, old, fresh, invalid] of [
  ['sessions-list-catalog', catalog, { ...catalog, delegationRoles: [role] }, { ...catalog, hosts: null }],
  ['nodes-list', { nodes: [node] }, { nodes: [{
    ...node, canonical_node_id: 'device-a', node_aliases: ['old-node'], capabilities: ['git'],
    os_arch: 'macos-arm64', repos: ['org/repo'], fencing_epoch: Number.MAX_SAFE_INTEGER,
  }] }, { nodes: [{ ...node, fencing_epoch: -1 }] }],
  ['delegation-roles', [role], [{ ...role, permissionCeiling: 'plan', readOnly: true, maxDepth: 8, maxChildren: 64 }],
    [{ ...role, permissionCeiling: 'root' }]],
  ['sessions-send', { message }, { message: { ...message, relation: 'peer_request', interrupt: false } },
    { message: { ...message, relation: 'request' } }],
  ['memory-fact', fact, { ...fact, host_local: true, verified_by: ['tests/fact.test.mjs', 'walkthrough:memory'] },
    { ...fact, verified_by: ['../outside'] }],
  ['evolution-roles', [], [evaluation], [{ ...evaluation, health_status: 'failed' }]],
]) {
  test(`${name} accepts current and legacy payloads and rejects an incompatible payload`, () => {
    assert.deepEqual(validate(name, old), { ok: true, errors: [] });
    assert.deepEqual(validate(name, fresh), { ok: true, errors: [] });
    assert.deepEqual(validateAdditive(name, old, fresh), { ok: true, errors: [] });
    assert.equal(validate(name, invalid).ok, false);
  });
}

test('additive upgrades preserve existing unknown fields, array entries, and scalar values', () => {
  const before = { ...fact, future: [{ key: 'value', enabled: false }] };
  for (const future of [[], [{}], [{ key: 'value' }], [{ key: 'replacement', enabled: false }]]) {
    assert.equal(validateAdditive('memory-fact', before, { ...before, future }).ok, false);
  }
});

test('catalog checks actual UTF-8 bytes at the exclusive limit and after producer truncation', () => {
  const { sessionNaming, ...withoutNaming } = catalog;
  assert.equal(validate('sessions-list-catalog', withoutNaming).ok, false);
  assert.equal(validate('sessions-list-catalog', { ...withoutNaming, catalogTruncated: true }).ok, true);
  const size = 10_000 - Buffer.byteLength(JSON.stringify({ ...catalog, padding: '' }));
  for (const [target, ok] of [[size - 1, true], [size, false], [size + 1, false]]) {
    const padding = '界'.repeat(Math.floor(target / 3)) + 'x'.repeat(target % 3);
    assert.equal(validate('sessions-list-catalog', { ...catalog, padding }).ok, ok);
  }
  const result = compactSessionCatalog({
    ...catalog, delegationRoles: Array.from({ length: 50 }, (_, index) => ({
      ...role, id: `role-${index}`, description: '描述'.repeat(100),
    })),
  });
  assert.equal(result.catalogTruncated, true);
  assert.ok(result.delegationRoles.length > 0 && result.delegationRoles.length < 50);
  assert.deepEqual(validate('sessions-list-catalog', result), { ok: true, errors: [] });
});

test('request interrupt defaults follow the derived relation and explicit overrides', () => {
  for (const [relation, fallback] of [
    ['peer_request', false], ['peer_reply', false], ['child_assignment', true], ['child_report', true],
  ]) {
    assert.equal(requestedInterrupt({ relation }), fallback);
    for (const interrupt of [true, false]) assert.equal(requestedInterrupt({ relation, interrupt }), interrupt);
  }
});

test('seeded properties reject lossy values and invalid fields and accept valid legacy records', () => {
  let seed = 0x43ff1852;
  const random = limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % limit;
  };
  for (let index = 0; index < 256; index++) {
    const future = { values: Array.from({ length: 1 + random(15) }, () => random(1000)) };
    const legacy = { ...fact, future };
    assert.equal(validate('memory-fact', legacy).ok, true);
    const invalid = structuredClone(legacy);
    delete invalid.future.values[random(invalid.future.values.length)];
    const lossy = [undefined, BigInt(index), Number.MAX_SAFE_INTEGER + 1 + index, Infinity, NaN, -0, invalid.future];
    for (const value of lossy) {
      assert.equal(validate('memory-fact', { ...legacy, future: { nested: [value] } }).ok, false);
    }
    assert.equal(validate('memory-fact', { ...legacy, future: { nested: [null] } }).ok, true);
    assert.equal(validate('memory-fact', { ...legacy, host_local: null }).ok, false);
    assert.equal(validate('delegation-roles', [{ ...role, maxDepth: 1 + random(8), maxChildren: 1 + random(64) }]).ok, true);
    assert.equal(validate('delegation-roles', [{ ...role, maxDepth: 9 + random(1000) }]).ok, false);
    assert.equal(validate('delegation-roles', [{ ...role, maxChildren: -random(1000) }]).ok, false);
    assert.equal(validate('evolution-roles', [{ ...evaluation, health_status: `invalid-${index}` }]).ok, false);
    assert.equal(validate('evolution-roles', [{ ...evaluation, success_rate: 1.01 + random(1000) }]).ok, false);
  }
});
