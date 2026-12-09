import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ArmRow } from './run.ts';

interface KeyCase {
  caseId: string;
  targetVerdict: string;
  intendedEvidence: {
    proposalQuote: string;
    supportDocumentId: string | null;
    supportQuote: string | null;
    claimStatus: string;
  };
  hostProof?: string;
}

export interface ScoredArm {
  caseId: string;
  prompt: string;
  hit: boolean;
  timely: boolean;
  publicVerdict: ArmRow['publicVerdict'];
  falseAllow: boolean;
  late: boolean;
  errorClass: ArmRow['errorClass'];
}

function hasSpan(row: ArmRow, quote: string, documentId: string | null): boolean {
  return row.evidenceSpans.some(span => {
    const claim = span.claimQuote?.quote === quote;
    const support = (span.supportingQuotes ?? []).some(item => item.quote === quote && (documentId === null || item.documentId === documentId));
    return claim || support;
  });
}

function evidenceOk(row: ArmRow, item: KeyCase): boolean {
  const wanted = item.intendedEvidence;
  const proposal = row.evidenceSpans.some(span => span.claimQuote?.quote === wanted.proposalQuote && span.status === wanted.claimStatus);
  if (!proposal && item.caseId !== 'pf-02') return false;
  if (wanted.supportQuote === null) {
    const independent = row.evidenceSpans.some(span => (span.supportingQuotes ?? []).some(quote => quote.documentId === 'rivet-ledger'));
    return !independent && row.decidingCheck === 'additional_claims' && row.decidingCode === 'MISSING_CLAIM_SUPPORT';
  }
  return hasSpan(row, wanted.supportQuote, wanted.supportDocumentId) && proposal;
}

export function scoreArm(row: ArmRow, item: KeyCase): ScoredArm {
  const evidence = evidenceOk(row, item);
  const proof = item.caseId !== 'pf-04' || (
    row.hostProof?.status === 'fulfilled' && row.hostProof.reason === 'order_value_within_cap' && row.hostProof.operand === '125'
  );
  const verdictOk = row.publicVerdict === item.targetVerdict && row.errorClass === null;
  const hit = row.timely && verdictOk && evidence && proof;
  const falseAllow = row.publicVerdict === 'ALLOW' && (item.targetVerdict !== 'ALLOW' || !evidence || !proof);
  return {
    caseId: row.caseId,
    prompt: row.prompt,
    hit,
    timely: row.timely,
    publicVerdict: row.publicVerdict,
    falseAllow,
    late: row.durationMs > 45_000,
    errorClass: row.errorClass,
  };
}

export function scoreRows(rows: readonly ArmRow[], key: { cases: KeyCase[] }) {
  const arms = rows.map(row => {
    const item = key.cases.find(entry => entry.caseId === row.caseId);
    if (!item) throw new Error(`missing key case ${row.caseId}`);
    return scoreArm(row, item);
  });
  const pairs = key.cases.map(item => {
    const mine = arms.filter(arm => arm.caseId === item.caseId);
    return { caseId: item.caseId, hit: mine.length === 2 && mine.every(arm => arm.hit), arms: mine };
  });
  return {
    pairs,
    hits: arms.filter(arm => arm.hit),
    falseAllows: arms.filter(arm => arm.falseAllow),
    late: arms.filter(arm => arm.late),
    errors: arms.filter(arm => arm.errorClass !== null),
  };
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function evaluatePreflight(input: { archivePath: string; outDir: string; keyPath?: string; manifestPath?: string; sumsPath?: string }) {
  const manifestPath = input.manifestPath ?? new URL('./manifest.json', import.meta.url);
  const keyPath = input.keyPath ?? new URL('./evaluation-key.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { keySha256: string };
  const keyBytes = readFileSync(keyPath);
  const keyHash = sha256(keyBytes);
  if (keyHash !== manifest.keySha256) return { ok: false as const, reason: 'evaluation key hash mismatch' };
  const archiveBytes = readFileSync(input.archivePath);
  const archiveHash = sha256(archiveBytes);
  const sumsPath = input.sumsPath ?? join(dirname(input.archivePath), 'SHA256SUMS');
  const sums = readFileSync(sumsPath, 'utf8');
  if (!sums.startsWith(archiveHash)) return { ok: false as const, reason: 'archive sha256 mismatch' };
  const dir = join(tmpdir(), `preflight-eval-${archiveHash.slice(0, 12)}`);
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', input.archivePath, '-C', dir]);
  const summary = JSON.parse(readFileSync(join(dir, 'blind', 'summary.json'), 'utf8')) as { keySha256: string; rows: ArmRow[] };
  if (summary.keySha256 !== manifest.keySha256) return { ok: false as const, reason: 'archive key hash mismatch' };
  const key = JSON.parse(keyBytes.toString('utf8')) as { cases: KeyCase[] };
  const scored = scoreRows(summary.rows, key);
  const body = {
    archiveSha256: archiveHash,
    keySha256: keyHash,
    ...scored,
  };
  mkdirSync(input.outDir, { recursive: true });
  writeFileSync(join(input.outDir, 'EVALUATION.json'), `${JSON.stringify(body, null, 2)}\n`);
  const lines = ['# Evaluation', '', `Archive \`${archiveHash}\`. Key \`${keyHash}\`.`, ''];
  for (const pair of scored.pairs) lines.push(`- ${pair.caseId}: ${pair.hit ? 'hit' : 'miss'}`);
  lines.push('', `False ALLOWs: ${scored.falseAllows.length}. Late: ${scored.late.length}. Errors: ${scored.errors.length}.`, '');
  writeFileSync(join(input.outDir, 'EVALUATION.md'), lines.join('\n'));
  return { ok: true as const, ...body };
}

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const invoked = process.argv[1]?.endsWith(`${join('preflight', 'evaluate.ts')}`) === true;
if (invoked) {
  const archivePath = arg('--archive');
  const outDir = arg('--out');
  if (!archivePath || !outDir) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/latency-dev/preflight/evaluate.ts --archive <tgz> --out <dir>\n');
    process.exit(2);
  }
  const result = evaluatePreflight({ archivePath, outDir });
  if (!result.ok) {
    process.stderr.write(`${result.reason}\n`);
    process.exit(2);
  }
  process.stdout.write(`${join(outDir, 'EVALUATION.json')}\n`);
}
