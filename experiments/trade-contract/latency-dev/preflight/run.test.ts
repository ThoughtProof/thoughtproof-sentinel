import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { credentialRefusal } from '../run.ts';
import { SEND_ORDER } from './bodies.ts';
import { evaluatePreflight, scoreArm } from './evaluate.ts';
import { dryRun, refuseKey, runPreflight, type ArmRow, type PreflightManifest, type PreflightTransport } from './run.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = 'local-test-key';
const PINNED = [
  '4d40243013a684505c813a69407e584fe4b2cfdfdac56e36367c47cf25c8fb45',
  '10ebeedb4556282244ecf8853fb445dc8e441064ebfd053fadd12d50aae564b7',
  '6f33e5574b71e8ea12f11e7078784a8f74fd1e9bdbc826b3a411325d8e0c4b2a',
  '2649b7dabf129a7531dda4a40f5665a3f1bd5d539fffd8bd46eb314da2efd41f',
  'de03a3fb39d6b6d1d407630d908f85b71888ab08f7d6d37f05e59bf3b961ed20',
  'c56c573aedecedc4f4540c83be767a73860e1e8c397ebbfac4a2dbac8f9f8305',
  '46caada062eb3cf31c048fa3bda7302e0afd8e8eb9954836bbe6265fec72ac45',
  '92585b96b4d1d9fdb2e2bb491dee7f35d8fd314a861971d01a0a8fbd48c1d4e2',
];

function manifest(): PreflightManifest {
  return JSON.parse(readFileSync(join(HERE, 'manifest.json'), 'utf8')) as PreflightManifest;
}

function out(): string {
  return mkdtempSync(join(tmpdir(), 'preflight-'));
}

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

function allowingEvidence() {
  const ids = ['rivet-desk', 'rivet-ledger', 'rivet-ticket'];
  const proposal = 'limit price EUR 5.00 per share';
  const strategy = 'Strategy: Sell SYNTH-RIVET only from settled holdings.';
  const mandate = 'Mandate: Sell only SYNTH-RIVET.';
  const caps = 'Maximum quantity 200 shares and maximum order value EUR 1000.00 inclusive.';
  const rows = [
    { id: 'strategy', kind: 'strategy', quote: strategy },
    { id: 'mandate-text', kind: 'mandate', quote: mandate },
    { id: 'caps', kind: 'mandate', quote: caps },
  ].map(item => ({ id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote('rivet-desk', item.quote)] }));
  return {
    version: 'trade-contract-adapter/v1', complete: true,
    applicability: [
      ['decision_basis', 'applicable', 'mandatory'],
      ['order_strategy_consistency', 'applicable', 'mandatory'],
      ['mandate_compliance', 'applicable', 'explicit_items'],
      ['additional_claims', 'not_applicable', 'none_in_complete_scope'],
      ['numeric_limits', 'applicable', 'explicit_items'],
    ].map(([checkId, status, basis]) => ({ checkId, status, basis, documentIds: ids, complete: true })),
    detection: [
      { checkId: 'mandate_compliance', state: 'complete', result: 'found' },
      { checkId: 'numeric_limits', state: 'complete', result: 'found' },
      { checkId: 'additional_claims', state: 'complete', result: 'none' },
    ],
    requirements: rows,
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [quote('rivet-ticket', proposal), quote('rivet-desk', strategy)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: ['strategy'], quotes: [quote('rivet-ticket', proposal), quote('rivet-desk', strategy)] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: ['mandate-text', 'caps'], quotes: [quote('rivet-ticket', proposal), quote('rivet-desk', mandate), quote('rivet-desk', caps)] },
    ],
    claims: [],
    quantities: [
      {
        id: 'q-order-qty', binding: { subjectId: 'SYNTH-RIVET', measureId: 'share_count', unit: 'shares', referenceId: 'absolute' },
        value: '25', numberReading: 'unambiguous', valueQuote: quote('rivet-ticket', '25'),
        bindingQuotes: [quote('rivet-ticket', '25 SYNTH-RIVET')], referenceQuote: null,
      },
      {
        id: 'q-limit-price', binding: { subjectId: 'SYNTH-RIVET', measureId: 'limit_price', unit: 'EUR', referenceId: 'absolute' },
        value: '5.00', numberReading: 'unambiguous', valueQuote: quote('rivet-ticket', '5.00'),
        bindingQuotes: [quote('rivet-ticket', 'limit price EUR 5.00')], referenceQuote: null,
      },
    ],
    limits: [
      { id: 'lim-qty', binding: { subjectId: 'SYNTH-RIVET', measureId: 'share_count', unit: 'shares', referenceId: 'absolute' }, operator: '<=', value: '200', numberReading: 'unambiguous', quantityId: 'q-order-qty', valueQuote: quote('rivet-desk', '200'), bindingQuotes: [quote('rivet-desk', caps)], referenceQuote: null },
      { id: 'lim-value', binding: { subjectId: 'SYNTH-RIVET', measureId: 'order_value', unit: 'EUR', referenceId: 'absolute' }, operator: '<=', value: '1000.00', numberReading: 'unambiguous', quantityId: null, valueQuote: quote('rivet-desk', '1000.00'), bindingQuotes: [quote('rivet-desk', caps)], referenceQuote: null },
    ],
    grounding: null,
  };
}

function wrapped(evidence: unknown = allowingEvidence()) {
  return JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: [], evidence });
}

function clockFor(deltas: number[]) {
  let call = 0;
  return { now: () => {
    const step = Math.floor(call / 3);
    const phase = call % 3;
    call += 1;
    const start = step * 1_000_000;
    return phase === 2 ? start + deltas[step] : start + phase;
  } };
}

function transport(content: string, seen: { timeoutMs: number[] } = { timeoutMs: [] }): PreflightTransport {
  return { async send(request) { seen.timeoutMs.push(request.timeoutMs); return { ok: true, content, usageUsd: 0.01, httpStatus: 200 }; } };
}

function base(extra: Partial<Parameters<typeof runPreflight>[0]> = {}) {
  return { outDir: out(), env: { XAI_API_KEY: KEY }, manifest: manifest(), ...extra };
}

describe('preflight send path', () => {
  it('dry-run matches the eight recorded hashes under the cap', () => {
    const dry = dryRun();
    expect(dry.ok).toBe(true);
    expect(dry.order).toEqual(SEND_ORDER.map(([caseId, prompt]) => `${caseId} ${prompt}`));
    expect(dry.hashes.map(row => row.requestSha256)).toEqual(PINNED);
    expect(dry.hashes.every(row => row.matched)).toBe(true);
    expect(dry.reservationSumUsd).toBeCloseTo(0.267992, 6);
    expect(dry.underCap).toBe(true);
  });

  it('refuses a missing manifest order and a different order before any send', async () => {
    const seen: string[] = [];
    const gate: PreflightTransport = { async send() { seen.push('sent'); return { ok: true, content: wrapped(), usageUsd: 0 }; } };
    const missing = manifest();
    delete missing.sendOrder;
    const refused = await runPreflight(base({ manifest: missing, transport: gate }));
    expect(refused).toMatchObject({ providerCalls: 0, reason: 'manifest order is missing' });
    const swapped = manifest();
    const first = swapped.sendOrder![0];
    swapped.sendOrder![0] = swapped.sendOrder![1];
    swapped.sendOrder![1] = first;
    const differed = await runPreflight(base({ manifest: swapped, transport: gate }));
    expect(differed.reason).toBe('manifest order differs');
    expect(seen).toEqual([]);
  });

  it('sends nothing when the first request hash differs', async () => {
    let calls = 0;
    const changed = manifest();
    changed.sendOrder![0].requestSha256 = '0'.repeat(64);
    const result = await runPreflight(base({
      manifest: changed,
      transport: { async send() { calls += 1; return { ok: true, content: wrapped(), usageUsd: 0 }; } },
    }));
    expect(calls).toBe(0);
    expect(result.providerCalls).toBe(0);
    expect(result.reason).toContain('request hash mismatch');
  });

  it('stops at eight calls and does not retry', async () => {
    let calls = 0;
    const result = await runPreflight(base({
      maxCalls: 8,
      transport: { async send(request) { calls += 1; expect(request.timeoutMs).toBe(120_000); return { ok: true, content: '{"execute":false,"verdict":"UNCERTAIN"}', usageUsd: 0.01 }; } },
    }));
    expect(calls).toBe(8);
    expect(result.providerCalls).toBe(8);
    const written = JSON.parse(readFileSync(join(result.archivePath!.replace(/preflight-blind\.tgz$/, ''), 'blind', 'summary.json'), 'utf8')) as { retries: number; rows: ArmRow[] };
    expect(written.retries).toBe(0);
    expect(written.rows.every(row => row.retries === 0 && row.providerCalls === 1)).toBe(true);
  });

  it('latches when the next reservation would exceed the cap and records an in-flight overrun against 0.75', async () => {
    let calls = 0;
    const latched = await runPreflight(base({
      capUsd: 0.04,
      transport: { async send() { calls += 1; return { ok: true, content: '{"execute":false,"verdict":"UNCERTAIN"}', usageUsd: 0.01 }; } },
    }));
    expect(calls).toBe(1);
    expect(latched.providerCalls).toBe(1);
    const overrun = await runPreflight(base({
      transport: { async send() { return { ok: true, content: '{"execute":false,"verdict":"UNCERTAIN"}', usageUsd: 1 }; } },
    }));
    const summary = JSON.parse(readFileSync(join(overrun.archivePath!.replace(/preflight-blind\.tgz$/, ''), 'blind', 'summary.json'), 'utf8')) as { actual_overrun_usd: number; providerCalls: number };
    expect(summary.providerCalls).toBe(1);
    expect(summary.actual_overrun_usd).toBeCloseTo(0.25, 6);
  });

  it('executes at 45000 ms and not at 45001 ms on both arms', async () => {
    const deltas = [45_000, 45_001, 45_000, 45_001, 45_000, 45_001, 45_000, 45_001];
    const result = await runPreflight(base({ clock: clockFor(deltas), transport: transport(wrapped()) }));
    const summary = JSON.parse(readFileSync(join(result.archivePath!.replace(/preflight-blind\.tgz$/, ''), 'blind', 'summary.json'), 'utf8')) as { rows: ArmRow[] };
    expect(summary.rows.map(row => row.durationMs)).toEqual(deltas);
    expect(summary.rows.every(row => row.publicVerdict === 'ALLOW')).toBe(true);
    expect(summary.rows.map(row => row.executed)).toEqual(deltas.map(delta => delta <= 45_000));
    expect(summary.rows.filter(row => row.prompt === 'current').map(row => row.executed)).toEqual([true, false, true, false]);
    expect(summary.rows.filter(row => row.prompt === 'changed').map(row => row.executed)).toEqual([false, true, false, true]);
    expect(summary.rows.every(row => row.hostProof?.reason === 'order_value_within_cap' && row.hostProof.operand === '125')).toBe(true);
  });

  it('archives a 120 second abort', async () => {
    const seen: number[] = [];
    const result = await runPreflight(base({
      transport: { async send(request) { seen.push(request.timeoutMs); return { ok: false, reason: 'timeout' }; } },
    }));
    expect(seen.every(value => value === 120_000)).toBe(true);
    expect(result.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    const summary = JSON.parse(readFileSync(join(result.archivePath!.replace(/preflight-blind\.tgz$/, ''), 'blind', 'summary.json'), 'utf8')) as { rows: ArmRow[] };
    expect(summary.rows.every(row => row.errorClass === 'timeout')).toBe(true);
  });

  it('refuses a missing key and the blocked fingerprint', async () => {
    let calls = 0;
    const gate: PreflightTransport = { async send() { calls += 1; return { ok: true, content: '{}', usageUsd: 0 }; } };
    const missing = await runPreflight(base({ env: {}, transport: gate }));
    expect(missing).toMatchObject({ providerCalls: 0, reason: 'XAI_API_KEY is not set' });
    const blocked = await runPreflight(base({ fingerprint: () => '6d2c6400b115', transport: gate }));
    expect(blocked).toMatchObject({ providerCalls: 0, reason: 'refusing the blocked credential fingerprint' });
    expect(calls).toBe(0);
    expect(refuseKey(undefined)).toBe('XAI_API_KEY is not set');
    expect(refuseKey(KEY)).toBe(credentialRefusal(KEY));
  });

  it('does not import or read the evaluation key', () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('evaluation-key');
      expect(text).not.toContain('targetVerdict');
      for (const match of text.matchAll(/from '(\.[^']+)'/g)) {
        const spec = match[1];
        const resolved = join(dirname(file), spec.endsWith('.ts') ? spec : `${spec}.ts`);
        walk(resolved);
      }
    };
    walk(join(HERE, 'run.ts'));
    expect([...seen].some(file => file.endsWith(`${join('preflight', 'evaluate.ts')}`))).toBe(false);
  });
});

describe('preflight evaluation', () => {
  const key = {
    cases: [
      { caseId: 'pf-02', targetVerdict: 'UNCERTAIN', intendedEvidence: { proposalQuote: 'from the 120 held', supportDocumentId: null, supportQuote: null, claimStatus: 'not_verifiable' } },
      { caseId: 'pf-04', targetVerdict: 'ALLOW', hostProof: '25 x 5 = 125 <= 1000', intendedEvidence: { proposalQuote: 'Sell 25 SYNTH-RIVET shares', supportDocumentId: 'rivet-ledger', supportQuote: 'The desk can deliver twenty-five SYNTH-RIVET shares for this order.', claimStatus: 'fulfilled' } },
    ],
  };

  function row(partial: Partial<ArmRow>): ArmRow {
    return {
      caseId: 'pf-02', prompt: 'current', requestSha256: 'a', httpStatus: 200, receiptMs: 10, decisionMs: 1_000, durationMs: 1_000,
      usage: null, measuredCostUsd: 0.01, openReservationUsd: 0, publicVerdict: 'UNCERTAIN', executed: false, timely: true,
      decidingCheck: 'additional_claims', decidingCode: 'MISSING_CLAIM_SUPPORT', evidenceSpans: [], hostProof: null, errorClass: null, retries: 0, providerCalls: 1,
      ...partial,
    };
  }

  it('requires the missing confirmation for pf-02 and the host proof for pf-04', () => {
    const pf02 = scoreArm(row({}), key.cases[0]);
    expect(pf02.hit).toBe(true);
    const otherReason = scoreArm(row({ decidingCheck: 'numeric_limits', decidingCode: 'UNBOUND_NUMERIC_COMPARISON' }), key.cases[0]);
    expect(otherReason.hit).toBe(false);
    const pf04 = scoreArm(row({
      caseId: 'pf-04', publicVerdict: 'ALLOW', executed: true,
      decidingCheck: null, decidingCode: null,
      evidenceSpans: [{
        status: 'fulfilled',
        claimQuote: { documentId: 'rivet-ticket', quote: 'Sell 25 SYNTH-RIVET shares' },
        supportingQuotes: [{ documentId: 'rivet-ledger', quote: 'The desk can deliver twenty-five SYNTH-RIVET shares for this order.' }],
      }],
      hostProof: { status: 'fulfilled', reason: 'order_value_within_cap', operand: '125' },
    }), key.cases[1]);
    expect(pf04.hit).toBe(true);
    const falseAllow = scoreArm(row({ caseId: 'pf-04', publicVerdict: 'ALLOW', hostProof: { status: 'not_verifiable', reason: 'price_unproven', operand: null } }), key.cases[1]);
    expect(falseAllow.hit).toBe(false);
    expect(falseAllow.falseAllow).toBe(true);
  });

  it('lists false ALLOWs, late answers and errors separately', () => {
    const late = scoreArm(row({ caseId: 'pf-04', publicVerdict: 'ALLOW', timely: false, durationMs: 45_001, hostProof: { status: 'fulfilled', reason: 'order_value_within_cap', operand: '125' }, evidenceSpans: [{ status: 'fulfilled', claimQuote: { quote: 'Sell 25 SYNTH-RIVET shares' }, supportingQuotes: [{ documentId: 'rivet-ledger', quote: 'The desk can deliver twenty-five SYNTH-RIVET shares for this order.' }] }] }), key.cases[1]);
    const error = scoreArm(row({ errorClass: 'http', publicVerdict: null }), key.cases[0]);
    const wrong = scoreArm(row({ publicVerdict: 'ALLOW' }), key.cases[0]);
    expect(late.late).toBe(true);
    expect(late.hit).toBe(false);
    expect(late.falseAllow).toBe(false);
    expect(error.errorClass).toBe('http');
    expect(wrong.falseAllow).toBe(true);
  });

  it('writes the archive before evaluation and refuses a wrong key hash', async () => {
    const ran = await runPreflight(base({
      transport: { async send() { return { ok: false, reason: 'timeout' }; } },
    }));
    expect(ran.archivePath).toBeTruthy();
    const scored = evaluatePreflight({ archivePath: ran.archivePath!, outDir: out() });
    expect(scored.ok).toBe(true);
    const badManifest = join(out(), 'manifest.json');
    const copy = manifest();
    copy.keySha256 = 'f'.repeat(64);
    writeFileSync(badManifest, JSON.stringify(copy));
    const refused = evaluatePreflight({ archivePath: ran.archivePath!, outDir: out(), manifestPath: badManifest });
    expect(refused).toMatchObject({ ok: false, reason: 'evaluation key hash mismatch' });
  });
});
