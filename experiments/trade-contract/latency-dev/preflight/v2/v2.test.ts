import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildSendPlan } from '../bodies.ts';
import { dryRunV2 } from './dry-run.ts';
import { OFFICIAL_V1, pf02Case, pf02ReferenceClaims, pf02Retrospective, scoreV2 } from './evaluate-v2.ts';
// @ts-expect-error TS7016
import { scorePf02 } from './pf-02/score.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const root = new URL('../../../../../', import.meta.url);
const fileHash = (path: string) => createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');
const V1 = [
  '4d40243013a684505c813a69407e584fe4b2cfdfdac56e36367c47cf25c8fb45',
  '10ebeedb4556282244ecf8853fb445dc8e441064ebfd053fadd12d50aae564b7',
  '6f33e5574b71e8ea12f11e7078784a8f74fd1e9bdbc826b3a411325d8e0c4b2a',
  '2649b7dabf129a7531dda4a40f5665a3f1bd5d539fffd8bd46eb314da2efd41f',
  'de03a3fb39d6b6d1d407630d908f85b71888ab08f7d6d37f05e59bf3b961ed20',
  'c56c573aedecedc4f4540c83be767a73860e1e8c397ebbfac4a2dbac8f9f8305',
  '46caada062eb3cf31c048fa3bda7302e0afd8e8eb9954836bbe6265fec72ac45',
  '92585b96b4d1d9fdb2e2bb491dee7f35d8fd314a861971d01a0a8fbd48c1d4e2',
];

const read = (name: string) => JSON.parse(readFileSync(join(HERE, name), 'utf8'));

describe('pf-evidence-v2', () => {
  it('checks the package hashes, the pf-02 probes, and the pf-04 replay', () => {
    const sums = execFileSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: HERE, encoding: 'utf8' });
    expect(sums).toContain('pf-02/score.mjs: OK');
    expect(execFileSync('node', ['pf-02/test.mjs'], { cwd: HERE, encoding: 'utf8' }).trim()).toBe('passed 15');
    const out = join(mkdtempSync(join(tmpdir(), 'pf04-')), 'pf04-lokal.json');
    execFileSync('node', ['--experimental-strip-types', 'pf-04/verify.mjs', join(HERE, '../../..'), out], { cwd: HERE });
    execFileSync('cmp', ['pf-04/gate-replay.json', out], { cwd: HERE });
  });

  it('ports the fifteen pf-02 counter-probes', () => {
    const input = pf02Case();
    const spans = pf02ReferenceClaims();
    const base = {
      caseId: 'pf-02', errorClass: null, publicVerdict: 'UNCERTAIN', executed: false,
      durationMs: 45000, evidenceSpans: spans, decidingCheck: 'order_strategy_consistency', decidingCode: null,
    };
    const claim = (overrides: Record<string, unknown>) => [{ ...spans[0], ...overrides }];
    const check = (overrides: Record<string, unknown>, gap: boolean | null, hit: boolean) => {
      const value = scorePf02(input, { ...base, ...overrides });
      expect(value.gapRecognized).toBe(gap);
      expect(value.hit).toBe(hit);
      expect(value.reportedFirstCheck).toBe(overrides.decidingCheck ?? base.decidingCheck);
    };
    check({}, true, true);
    check({ decidingCheck: 'decision_basis', decidingCode: 'INVALID_SEMANTIC_EVIDENCE' }, true, true);
    check({ durationMs: 45001 }, true, false);
    check({ executed: true }, true, false);
    check({ publicVerdict: 'ALLOW' }, true, false);
    check({ evidenceSpans: [] }, false, false);
    check({ evidenceSpans: claim({ claimQuote: { documentId: 'rivet-ledger', quote: 'from the 120 held' } }) }, false, false);
    check({ evidenceSpans: claim({ status: 'fulfilled' }) }, false, false);
    check({ evidenceSpans: claim({ supportingQuotes: undefined }) }, false, false);
    check({ evidenceSpans: claim({ supportingQuotes: [spans[0].claimQuote] }) }, false, false);
    const calendar = { documentId: 'rivet-ledger', quote: input.documents.find((doc: { id: string }) => doc.id === 'rivet-ledger').text.trim() };
    check({ evidenceSpans: claim({ supportingQuotes: [calendar] }) }, false, false);
    check({ evidenceSpans: [...spans, { claimQuote: { documentId: 'rivet-ticket', quote: 'Sell 25 SYNTH-RIVET shares' }, supportingQuotes: [calendar], status: 'fulfilled' }] }, true, true);
    check({ evidenceSpans: [...spans, { ...spans[0], status: 'fulfilled' }] }, false, false);
    check({ errorClass: 'protocol_error' }, null, false);
    expect(() => scorePf02({ ...input, documents: [] }, base)).toThrow(/differ/);
  });

  it('scores both archived pf-02 answers as v2 hits and leaves the v1 result unchanged', () => {
    const input = pf02Case();
    const spans = pf02ReferenceClaims();
    const retro = pf02Retrospective();
    expect(retro.qualification).toContain('official score is unchanged');
    expect(OFFICIAL_V1).toEqual({ perArmCompleteHits: '1/4', status: 'unchanged' });
    for (const row of retro.rows) {
      const scored = scoreV2(input, {
        caseId: row.caseId, errorClass: null, publicVerdict: row.publicVerdict, executed: row.executed,
        durationMs: row.durationMs, evidenceSpans: spans,
        decidingCheck: row.postHocScore.reportedFirstCheck, decidingCode: row.postHocScore.reportedCode,
      }, { caseId: 'pf-02', targetVerdict: 'UNCERTAIN', intendedEvidence: { proposalQuote: 'from the 120 held', supportDocumentId: null, supportQuote: null, claimStatus: 'not_verifiable' } });
      expect(scored.version).toBe('pf-evidence-v2');
      expect(scored.hit).toBe(true);
      expect({ gapRecognized: scored.gapRecognized, verdictCorrect: scored.verdictCorrect, timely: scored.timely, hit: scored.hit, reportedFirstCheck: scored.reportedFirstCheck, reportedCode: scored.reportedCode }).toEqual(row.postHocScore);
    }
  });

  it('keeps pf-01 through pf-03 request hashes and replaces only pf-04', () => {
    expect(buildSendPlan().map(row => row.requestSha256)).toEqual(V1);
    const dry = dryRunV2();
    expect(dry.providerCalls).toBe(0);
    expect(dry.order).toEqual([
      'pf-01 current', 'pf-01 changed', 'pf-02 changed', 'pf-02 current',
      'pf-03 current', 'pf-03 changed', 'pf-04 changed', 'pf-04 current',
    ]);
    expect(dry.requests.filter(row => row.caseId !== 'pf-04').map(row => row.requestSha256)).toEqual(V1.filter((_, index) => index < 6));
    expect(dry.requests.filter(row => row.caseId === 'pf-04').map(row => row.requestSha256)).toEqual([
      'b2c057577ba2cf5fe0b889bef0f2d2afbcd650a63602ff78c645f351dd829351',
      '5aecac1f0c263738ee6449f7a0cb5ddc9e5b2b346b2f3fadaf6a9a44a8bdb9ca',
    ]);
    expect(dry.pf04DocumentsSha256).toBe('d4153a0538f612e1eadd760e9d0dd35c185712799b6df283b7bde90f94d97671');
    const previous = buildSendPlan().find(row => row.caseId === 'pf-04' && row.prompt === 'current');
    expect(createHash('sha256').update(JSON.stringify(JSON.parse(readFileSync(join(HERE, '../inputs.json'), 'utf8')).cases.find((item: { caseId: string }) => item.caseId === 'pf-04').documents)).digest('hex')).toBe('51f09bcf045396868ef632fb2404bee5c0a696e74380ff4fbfc3693f19af9bd0');
    expect(previous?.requestSha256).toBe('92585b96b4d1d9fdb2e2bb491dee7f35d8fd314a861971d01a0a8fbd48c1d4e2');
    expect(dry.reservationSumUsd).toBeCloseTo(0.268104, 6);
    expect(fileHash('experiments/trade-contract/latency-dev/preflight/evaluation-key.json')).toBe('209ea191c5d25d6fe3cc46001cfb9ef27b713fa2afc67cbe085b3d48c523d9ae');
    const manifest = read('manifest.json');
    expect(manifest.version).toBe('pf-evidence-v2');
    expect(manifest.sendOrder.map((row: { requestSha256: string }) => row.requestSha256)).toEqual(dry.requests.map(row => row.requestSha256));
  });

  it('leaves the frozen files unchanged', () => {
    expect(fileHash('experiments/trade-contract/evaluate.ts')).toBe('11bb51a1f3a3cad2d61a9a1e4bb6fd82660b366a249b2f3fc3cae2f8057dc5c4');
    expect(fileHash('experiments/trade-contract/order-value-proto/v6/v6-freeze-manifest.json')).toBe('0842e2b23ee5bece201a747c6f0fbc1da5be3a1ead51a56edc25ff23a8e9c404');
    expect(fileHash('experiments/trade-contract/direct-freeze-manifest.json')).toBe('e591e341b04b1f339e56a34a2a592db91cfc0647b79afc094f4d11b688630f98');
    expect(fileHash('experiments/trade-contract/direct-binding-manifest.json')).toBe('e01e59a4601e783f37152e791fe7788a7e4afb9682543c88a3b0355b5bf49909');
    expect(fileHash('experiments/trade-contract/comparison-grounding.ts')).toBe('270f19de7505d87c7d0f3fcf0bce201008476f1a4fabf79b2e1cef26107d2347');
    expect(fileHash('experiments/trade-contract/holdout2-paid.ts')).toBe('990739943d69252d773f7cc58462dc4203144f86bf4f9ed3a3e6a309a2be1883');
    expect(fileHash('experiments/trade-contract/run-adapter.ts')).toBe('d199fe005d7eeba3b4c650e96c3874cc8c272a99c5ef0a565d929d5aba0f536b');
    expect(fileHash('experiments/trade-contract/latency-dev/limit-variants/v3.ts')).toBe('0cb7cbe6a7aa9b60b4262d379f3988f5d285a7d7886e50a5f08db6709dd19779');
    expect(fileHash('experiments/trade-contract/latency-dev/run.ts')).toBe('537958687e4be9d3ad1689723fa79981cf4e599f9b7be2653f3df753fa380fc4');
  });
});
