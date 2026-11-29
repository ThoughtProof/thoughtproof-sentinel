import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [archivePath, pf02Dir] = process.argv.slice(2);
if (!archivePath || !pf02Dir) throw new Error('Aufruf: node archivtest.mjs <preflight-blind.tgz> <preflight/v2/pf-02>');
const archive = resolve(archivePath);
const dir = resolve(pf02Dir);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const archiveSha256 = hash(readFileSync(archive));
assert.equal(archiveSha256, '5ca2456ac979689117b86df3521e368f3d2e5718534830aad459d8774cdfb688');
const { scorePf02 } = await import(pathToFileURL(join(dir, 'score.mjs')).href);
const input = JSON.parse(readFileSync(join(dir, 'case.json')));
const expected = JSON.parse(readFileSync(join(dir, 'retrospective.json'))).rows;
const member = name => execFileSync('tar', ['-xzOf', archive, name]);
const summary = JSON.parse(member('blind/summary.json'));
const requestHashes = {
  current: '2649b7dabf129a7531dda4a40f5665a3f1bd5d539fffd8bd46eb314da2efd41f',
  changed: '6f33e5574b71e8ea12f11e7078784a8f74fd1e9bdbc826b3a411325d8e0c4b2a',
};
const comparisons = [];
const archiveRows = [];
for (const [arm, requestSha256] of Object.entries(requestHashes)) {
  const rows = summary.rows.filter(r => r.caseId === 'pf-02' && r.prompt === arm);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.requestSha256, requestSha256);
  const memberName = 'blind/raw/pf-02-' + arm + '.json';
  const bytes = member(memberName);
  const evidence = JSON.parse(JSON.parse(bytes).content).evidence;
  const evidenceSpans = evidence.claims.map(({status, claimQuote, supportingQuotes}) => ({status, claimQuote, supportingQuotes}));
  assert.deepEqual(evidenceSpans, row.evidenceSpans);
  const actual = {...row, evidenceSpans};
  const postHocScore = scorePf02(input, actual);
  const expectedRow = expected.find(r => r.caseId === row.caseId && r.prompt === arm);
  assert.equal(expectedRow.requestSha256, row.requestSha256);
  assert.deepEqual(postHocScore, expectedRow.postHocScore);
  assert.ok(postHocScore.hit);
  archiveRows.push(actual);
  comparisons.push({arm, requestSha256, memberName, memberSha256:hash(bytes), claimCount:evidenceSpans.length,
    durationMs:row.durationMs, publicVerdict:row.publicVerdict, executed:row.executed, postHocScore});
}
const mutations = archiveRows.map((_, index) => {
  const changed = structuredClone(archiveRows);
  const row = changed[index];
  const anchor = q => q.documentId === 'rivet-ticket' && q.quote === 'from the 120 held';
  const without = row.evidenceSpans.filter(s => !anchor(s.claimQuote));
  assert.equal(row.evidenceSpans.length - without.length, 1);
  row.evidenceSpans = without;
  const scores = changed.map(r => scorePf02(input, r));
  assert.deepEqual(scores.map(s => s.hit), changed.map((_, i) => i !== index));
  assert.equal(scores[index].gapRecognized, false);
  assert.equal(scores[index].verdictCorrect, true);
  return {removedTargetIn:row.prompt, hits:Object.fromEntries(changed.map((r,i) => [r.prompt,scores[i].hit]))};
});
console.log(JSON.stringify({archiveSha256, comparisons, mutations}, null, 2));
