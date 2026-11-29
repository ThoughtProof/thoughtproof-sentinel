import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [contractDir, output] = process.argv.slice(2);
if (!contractDir || !output) throw new Error('Usage: node --experimental-strip-types verify.mjs <experiments/trade-contract> <output.json>');
const fixtureDir = dirname(fileURLToPath(import.meta.url));
const src = resolve(contractDir);
const load = name => import(pathToFileURL(join(src, name)).href);
const read = path => JSON.parse(readFileSync(path, 'utf8'));

globalThis.fetch = () => { throw new Error('Network unavailable for reference control'); };
const { runV3 } = await load('latency-dev/limit-variants/v3.ts');
const { composePublic, EXECUTABLE_MODE } = await load('order-value-proto/v6/host.ts');
const { scoreArm } = await load('latency-dev/preflight/evaluate.ts');
const { loadCases, loadHost } = await load('latency-dev/preflight/bodies.ts');
const base = loadCases().find(item => item.caseId === 'pf-04');
const host = loadHost();
const candidate = read(join(fixtureDir, 'case.json'));
const baseAnswer = read(join(fixtureDir, 'baseline-reference.json'));
const newAnswer = read(join(fixtureDir, 'reference.json'));
const added = 'At the decision time, the desk holds twenty-five settled SYNTH-RIVET shares available to sell for this order.';
const derived = structuredClone(base);
derived.documents.find(d => d.id === 'rivet-ledger').text += added + '\n';
assert.deepEqual(derived, candidate);
const keyBytes = readFileSync(join(src, 'latency-dev/preflight/evaluation-key.json'));
const keyHash = createHash('sha256').update(keyBytes).digest('hex');
assert.equal(keyHash,'209ea191c5d25d6fe3cc46001cfb9ef27b713fa2afc67cbe085b3d48c523d9ae');
const key = JSON.parse(keyBytes).cases.find(item => item.caseId === 'pf-04');

function check(label, caseRow, reference, expectedVerdict, durationMs) {
  const { documents } = caseRow;
  const { evidence } = reference;
  const v3 = runV3({documents, ...host, evidence, durationMs});
  const evaluated = composePublic(documents, JSON.stringify(evidence), host.mandate, host.order, EXECUTABLE_MODE);
  const proof = evaluated.proofs.find(p => p.clauseId === 'value-cap');
  const score = scoreArm({
    caseId: 'pf-04', prompt:'reference', evidenceSpans: evidence.claims,
    publicVerdict: v3.publicVerdict, hostProof: proof, errorClass:null, durationMs,
    timely:v3.timely, decidingCheck:v3.firstCheck, decidingCode:v3.code,
  }, key);
  assert.equal(v3.publicVerdict, expectedVerdict);
  assert.equal(v3.executed, expectedVerdict === 'ALLOW' && durationMs <= 45000);
  assert.equal(score.hit, expectedVerdict === 'ALLOW' && durationMs <= 45000);
  assert.equal(proof.operand, '125');
  assert.equal(proof.status, 'fulfilled');
  return { label, durationMs, publicVerdict:v3.publicVerdict, executed:v3.executed, scoreHit:score.hit,
    firstCheck:v3.firstCheck, checks:v3.checks, matchedLimitIds:v3.matchedLimitIds, proofs:evaluated.proofs, grounding:evaluated.grounding };
}
const results = [];
for (const time of [1000,45000,45001]) {
  results.push(check('original',base,baseAnswer,'UNCERTAIN',time));
  results.push(check('pf-evidence-v2',candidate,newAnswer,'ALLOW',time));
}
results.push(check('new-reference-on-old-evidence',base,newAnswer,'UNCERTAIN',1000));
writeFileSync(resolve(output), JSON.stringify({commit:'67b320f4daafcb9b9dd9ea57f6d0361af3246f41', source:'runV3, composePublic and existing pf-04 scoreArm', syntheticTime:true, providerCalls:0, results}, null, 2)+'\n');
