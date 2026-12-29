// Replay saved public GitHub snapshots without contacting GitHub or a model.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirm, openLedger, preview, review } from './pa-self-audit.mjs';

const files = process.argv.slice(2);
if (!files.length) throw Error('Pass the paths of known-good merged PR snapshots');
const root = mkdtempSync(join(tmpdir(), 'pa-audit-replay-'));
const db = openLedger(root);
try {
  const results = { knownGood: 0, falseAlerts: 0, injected: 0, misses: 0, cacheHits: 0 };
  for (const path of files) {
    const pr = JSON.parse(readFileSync(path, 'utf8'));
    if (pr.state !== 'MERGED') throw Error('Expected merged snapshots');
    const task = String(pr.number);
    const first = review(db, task, pr);
    results.knownGood++;
    if (first.missing.length) results.falseAlerts++;
    confirm(db, first.key);
    const replay = review(db, task, pr);
    if (replay.cached) results.cacheHits++;
    confirm(db, replay.key);
    for (const change of [{body: ''}, {files: []}, {mergeCommit: null}]) {
      results.injected++;
      if (!review(db, task, {...pr, ...change}).missing.length) results.misses++;
    }
  }
  const { verified } = preview(db);
  console.log(JSON.stringify({ ...results, verified }));
  if (results.falseAlerts || results.misses || verified !== files.length ||
      results.cacheHits !== files.length) process.exitCode = 1;
} finally {
  db.close();
  rmSync(root, {recursive:true, force:true});
}
