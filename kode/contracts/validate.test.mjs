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

test('delegation-roles enforces conditional targetKind/target_kind requirements and rejects fallback or unknown fields', () => {
  // Valid legacy agent role (no targetKind), explicit camelCase agent, snake_case catalog agent, camelCase bot, snake_case bot.
  assert.deepEqual(validate('delegation-roles', [
    { id: 'r1', name: 'A', description: 'D', profileId: 'builtin-codex' },
    { id: 'r2', name: 'B', description: 'D', targetKind: 'agent', profileId: 'builtin-claude', enabled: true },
    { id: 'r3', name: 'C', description: 'D', target_kind: 'agent', profileId: 'builtin-codex', agent: 'Codex' },
    { id: 'r4', name: 'D', description: 'D', targetKind: 'bot', botId: 'bot_1', botSessionMode: 'child', enabled: true },
    { id: 'r5', name: 'E', description: 'D', target_kind: 'bot', bot_id: 'bot_1', bot_name: 'Partner', bot_session_mode: 'main', bot_status: 'available' },
  ]), { ok: true, errors: [] });

  // Invalid conditional cases:
  // 1) targetKind=bot without botId (even if profileId is present)
  assert.equal(validate('delegation-roles', [{ id: 'b1', name: 'B', description: 'D', targetKind: 'bot' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'b2', name: 'B', description: 'D', targetKind: 'bot', profileId: 'builtin-codex' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'b3', name: 'B', description: 'D', target_kind: 'bot' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'b4', name: 'B', description: 'D', targetKind: 'bot', botId: '' }]).ok, false);
  // 2) targetKind=agent (or omitted) without profileId (even if botId is present)
  assert.equal(validate('delegation-roles', [{ id: 'a1', name: 'A', description: 'D', targetKind: 'agent' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'a2', name: 'A', description: 'D', targetKind: 'agent', botId: 'bot_1' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'a3', name: 'A', description: 'D' }]).ok, false);
  assert.equal(validate('delegation-roles', [{ id: 'a4', name: 'A', description: 'D', target_kind: 'agent' }]).ok, false);
  // 3) fallback explicitly forbidden
  assert.equal(validate('delegation-roles', [{ id: 'f1', name: 'F', description: 'D', targetKind: 'bot', botId: 'bot_1', fallback: { profileId: 'builtin-codex' } }]).ok, false);
  // 4) unknown extra fields rejected
  assert.equal(validate('delegation-roles', [{ id: 'u1', name: 'U', description: 'D', profileId: 'builtin-codex', unknownExtra: true }]).ok, false);
});
