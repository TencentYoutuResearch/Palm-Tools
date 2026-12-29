import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review, confirm, preview, acknowledge, openLedger } from './pa-self-audit.mjs';

const pr = {
  number: 1, title: 'feat: ship', state: 'MERGED', files: [{path:'test.js'}],
  headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40), mergeCommit: {oid:'c'.repeat(40)},
  body: '## Local validation\nbase_sha: bbbbbbb\ncommands: node --test\npassed: 1 failed: 0 skipped: 0',
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pa-ledger-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  return root;
}

test('restart, replay, evidence, revision and policy', t => {
  const root = fixture(t);
  let db = openLedger(root);
  const first = review(db,'one',pr);
  assert.deepEqual(first.missing, []);
  confirm(db,first.key);
  db.close();
  db = openLedger(root);
  assert.equal(review(db,'one',pr).cached,true);
  confirm(db,first.key);
  assert.equal(preview(db).verified,1);
  for (const changed of [review(db,'one',pr,2), review(db,'two',pr),
    review(db,'one',{...pr, headRefOid:'d'.repeat(40)}), review(db,'one',{...pr, body:''})]) {
    assert.equal(changed.cached,false);
  }
  db.close();
});

test('only confirmed passes advance the snapshot, including late confirmations', t => {
  const db = openLedger(fixture(t));
  const late = review(db,'late',pr);
  for (const patch of [{body:''},{state:'CLOSED'},{files:[]},{mergeCommit:null},
    {state:'OPEN',isDraft:true},{baseRefOid:'d'.repeat(40)},{body:pr.body.replace('failed: 0','failed: 1')}]) {
    const result = review(db,'bad',{...pr,...patch});
    assert.ok(result.missing.length);
    confirm(db,result.key);
  }
  assert.equal(preview(db).verified,0);
  for (let i=0;i<40;i++) confirm(db,review(db,i,pr).key);
  const snapshot = preview(db);
  assert.equal(snapshot.verified,40);
  assert.deepEqual(preview(db),snapshot);
  confirm(db,late.key);
  acknowledge(db,snapshot.through);
  assert.equal(preview(db).verified,1);
  db.close();
});
