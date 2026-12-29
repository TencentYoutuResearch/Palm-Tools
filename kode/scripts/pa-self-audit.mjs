// Opt-in bridge helper. Only the trusted bridge may supply a public task digest.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { evaluateBody } from './check-pr-local-validation.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function openLedger(root = join(homedir(), '.kode', 'pa-audit')) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(root, 'ledger.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS verdicts (
      seq INTEGER PRIMARY KEY, key TEXT UNIQUE, missing TEXT, delivered INTEGER UNIQUE);
    CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY, position INTEGER);
    INSERT OR IGNORE INTO cursor VALUES (1,0);`);
  return db;
}

export function review(db, task, pr, policy = 1) {
  const paths = pr.files.map(file => file.path);
  const key = digest([task, pr.number, pr.headRefOid, pr.mergeCommit?.oid,
    digest([pr.body, pr.title, paths, pr.baseRefOid, pr.state, pr.isDraft]), policy]);
  db.exec('BEGIN IMMEDIATE');
  try {
    const cached = db.prepare('SELECT missing FROM verdicts WHERE key=?').get(key);
    if (cached) return { key, missing: JSON.parse(cached.missing), cached: true };
    const { fields, missing } = evaluateBody(pr.body, pr.title, paths);
    if (!paths.length || !/^[a-f0-9]{40}$/.test(pr.headRefOid)) missing.push('published changes');
    if (!(pr.state === 'OPEN' && !pr.isDraft || pr.state === 'MERGED' &&
        /^[a-f0-9]{40}$/.test(pr.mergeCommit?.oid))) missing.push('ready or merged PR');
    if (fields.base_sha && !pr.baseRefOid.startsWith(fields.base_sha)) missing.push('current base_sha');
    if (fields.failed > 0 || fields.passed === 0) missing.push('passing validation');
    db.prepare('INSERT INTO verdicts(key,missing) VALUES (?,?)').run(key, JSON.stringify(missing));
    return { key, missing, cached: false };
  } finally {
    db.exec('COMMIT');
  }
}

// Confirm only after the board write. A late confirmation must not fall behind the cursor.
export function confirm(db, key) {
  db.prepare(`UPDATE verdicts SET delivered=(SELECT coalesce(max(delivered),0)+1 FROM verdicts)
    WHERE key=? AND delivered IS NULL AND missing='[]'`).run(key);
}

export function preview(db) {
  return db.prepare(`SELECT count(*) AS verified, coalesce(max(delivered),0) AS through
    FROM verdicts WHERE delivered > (SELECT position FROM cursor WHERE id=1)`).get();
}

export function acknowledge(db, through) {
  db.prepare('UPDATE cursor SET position=max(position,?) WHERE id=1 AND ? <= (SELECT max(delivered) FROM verdicts)')
    .run(through, through);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [action, value, url, cwd] = process.argv.slice(2);
  const db = openLedger();
  if (action === 'preview') console.log(JSON.stringify(preview(db)));
  else if (action === 'ack') acknowledge(db, Number(value));
  else if (action === 'confirm') confirm(db, value);
  else if (action === 'check' && /^[0-9a-f]{64}$/.test(value) &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(url)) {
    const git = (...args) => execFileSync('git', args, {
      cwd, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const repo = new URL(url).pathname.split('/').slice(1, 3).join('/').toLowerCase();
    const linked = git('remote', '-v').split('\n').some(line => {
      const remote = line.split(/\s+/)[1]?.replace(/\.git$/, '').toLowerCase();
      return remote === 'https://github.com/' + repo || remote === 'git@github.com:' + repo;
    });
    if (!linked) {
      console.log(JSON.stringify({ missing: ['PR from this workspace repository'] }));
      process.exit(0);
    }
    const pr = JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json',
      'number,body,title,files,state,isDraft,headRefOid,baseRefOid,mergeCommit'],
    { timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const head = git('rev-parse', 'HEAD');
    // A feature checkout may still point to the pre-squash head. A main
    // checkout must contain GitHub's merge result, including a squash commit.
    let published = head === pr.headRefOid;
    if (!published && pr.state === 'MERGED' && /^[a-f0-9]{40}$/.test(pr.mergeCommit?.oid)) {
      try {
        git('merge-base', '--is-ancestor', pr.mergeCommit.oid, head);
        published = true;
      } catch { /* Unfetched or unrelated merge. Ask for evidence below. */ }
    }
    if (String(pr.number) !== url.split('/').at(-1) || !published) {
      console.log(JSON.stringify({ missing: ['published workspace HEAD on the referenced PR'] }));
    } else {
      console.log(JSON.stringify(review(db, digest([value, url]), pr)));
    }
  } else throw Error('Expected preview or a valid bridge request');
}
