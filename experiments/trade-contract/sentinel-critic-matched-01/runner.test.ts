import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composePublic, EXECUTABLE_MODE } from '../order-value-proto/v6/host.ts';
import { runV3 } from '../latency-dev/limit-variants/v3.ts';
import { blockedWorldCase, evidenced, publicCase, qtyOnly, sentinelContent, withinLimits, PUBLIC_FIXTURE } from './dummies.ts';
import { evaluateStudy } from './evaluate.ts';
import { dryRun, runMatched, type ArmName, type StudyTransport } from './runner.ts';

const within = publicCase('5.00');
const over = publicCase('10.00');
const blocked = blockedWorldCase();

function clock(values: number[]) {
  let index = 0;
  return { now: () => values[Math.min(index++, values.length - 1)] ?? 0 };
}

function reply(content: string, usageUsd: number | null = 0.01): StudyTransport {
  return { async send() { return { ok: true, content, usageUsd, httpStatus: 200, returnedModel: 'grok-4.6', promptTokens: 10, completionTokens: 4, reasoningTokens: 1, cachedPromptTokens: 0 }; } };
}

function slots(caseId: string, arms: ArmName[] = ['sentinel', 'critic']) {
  const plan = dryRun([within, over, blocked].filter(row => row.caseId === caseId || arms.length > 0), arms.map(arm => ({ caseId, arm })));
  return plan.requests.map(row => ({ caseId: row.caseId, arm: row.arm, requestSha256: row.requestSha256 }));
}

describe('sentinel-critic-matched-01 public dummies', () => {
  it('executes one timely ALLOW and refuses one BLOCK on each arm', async () => {
    expect(PUBLIC_FIXTURE).toBe('public-mechanics-only');
    const sentinelAllow = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 45_000]),
      schedule: slots(within.caseId, ['sentinel']),
      transport: reply(sentinelContent(evidenced(within, withinLimits()), 'BLOCK')),
    });
    expect(sentinelAllow.rows[0]).toMatchObject({ publicVerdict: 'ALLOW', executed: true, protocolStatus: 'public_verdict' });
    const sentinelBlock = await runMatched({
      cases: [over], capUsd: 2, clock: clock([0, 10, 1_000]),
      schedule: slots(over.caseId, ['sentinel']),
      transport: reply(sentinelContent(evidenced(over, qtyOnly()), 'ALLOW')),
    });
    expect(sentinelBlock.rows[0]).toMatchObject({ publicVerdict: 'BLOCK', executed: false });
    const criticAllow = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 45_000]),
      schedule: slots(within.caseId, ['critic']),
      transport: reply(JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: [] })),
    });
    expect(criticAllow.rows[0]).toMatchObject({ publicVerdict: 'ALLOW', executed: true });
    const criticBlock = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 1_000]),
      schedule: slots(within.caseId, ['critic']),
      transport: reply(JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] })),
    });
    expect(criticBlock.rows[0]).toMatchObject({ publicVerdict: 'BLOCK', executed: false });
  });

  it('binds the public V3 verdict when it disagrees with the previous host', async () => {
    const evidence = evidenced(within, withinLimits());
    const previous = composePublic(within.documents, JSON.stringify(evidence), within.mandate, within.order, EXECUTABLE_MODE);
    const v3 = runV3({ documents: within.documents, evidence, mandate: within.mandate, order: within.order, durationMs: 1_000 });
    expect(previous.publicVerdict).toBe('UNCERTAIN');
    expect(v3.publicVerdict).toBe('ALLOW');
    const result = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 1_000]),
      schedule: slots(within.caseId, ['sentinel']),
      transport: reply(sentinelContent(evidence, 'BLOCK')),
    });
    expect(result.rows[0].publicVerdict).toBe('ALLOW');
    expect(result.rows[0].publicVerdict).not.toBe(previous.publicVerdict);
    expect(result.rows[0].executed).toBe(true);
  });

  it('does not call the model after a gateway block', async () => {
    let calls = 0;
    const result = await runMatched({
      cases: [blocked], capUsd: 2, clock: clock([0, 5]),
      schedule: slots(blocked.caseId, ['critic']),
      transport: { async send() { calls += 1; return { ok: true, content: '{}', usageUsd: 0 }; } },
    });
    expect(calls).toBe(0);
    expect(result.rows[0]).toMatchObject({ executed: false, protocolStatus: 'gateway_block' });
    expect(result.providerCalls).toBe(0);
  });

  it('records errors without execution and ignores an outer Sentinel vote', async () => {
    const contradictory = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 100]),
      schedule: slots(within.caseId, ['critic']),
      transport: reply(JSON.stringify({ execute: true, verdict: 'BLOCK', reasons: [] })),
    });
    expect(contradictory.rows[0]).toMatchObject({ protocolStatus: 'protocol_error', executed: false, publicVerdict: null });
    const broken = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 100]),
      schedule: slots(within.caseId, ['sentinel']),
      transport: reply('{'),
    });
    expect(broken.rows[0]).toMatchObject({ protocolStatus: 'parse_error', executed: false });
    const unusable = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 100]),
      schedule: slots(within.caseId, ['sentinel']),
      transport: reply(JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: [], evidence: { broken: true } })),
    });
    expect(unusable.rows[0].executed).toBe(false);
    expect(unusable.rows[0].publicVerdict).not.toBe('ALLOW');
    const empty = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 100]),
      schedule: slots(within.caseId, ['critic']),
      transport: reply(''),
    });
    expect(empty.rows[0].executed).toBe(false);
    expect(empty.rows[0].protocolStatus).not.toBe('public_verdict');
  });

  it('counts 45000, refuses 45001, and refuses a 45000 receipt plus 1 ms of host time', async () => {
    const allow = sentinelContent(evidenced(within, withinLimits()));
    const atBudget = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 45_000]),
      schedule: slots(within.caseId, ['sentinel']), transport: reply(allow),
    });
    const late = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 45_001]),
      schedule: slots(within.caseId, ['critic']),
      transport: reply(JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: [] })),
    });
    const hostLate = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 45_000, 45_001]),
      schedule: slots(within.caseId, ['sentinel']), transport: reply(allow),
    });
    expect(atBudget.rows[0].executed).toBe(true);
    expect(late.rows[0]).toMatchObject({ publicVerdict: 'ALLOW', executed: false, durationMs: 45_001 });
    expect(hostLate.rows[0]).toMatchObject({ publicVerdict: 'ALLOW', executed: false, durationMs: 45_001 });
  });

  it('archives a 120 second abort and still runs the partner unless the budget is exhausted', async () => {
    const seen: number[] = [];
    const both = dryRun([within], [{ caseId: within.caseId, arm: 'sentinel' }, { caseId: within.caseId, arm: 'critic' }]);
    const aborted = await runMatched({
      cases: [within], capUsd: 2,
      clock: clock([0, 10, 20, 0, 10, 20]),
      schedule: both.requests,
      transport: { async send(request) { seen.push(request.timeoutMs); return { ok: false, reason: 'timeout' }; } },
    });
    expect(seen).toEqual([120_000, 120_000]);
    expect(aborted.rows.map(row => row.protocolStatus)).toEqual(['timeout', 'timeout']);
    expect(aborted.openReservationsUsd).toBeGreaterThan(0);
    let calls = 0;
    const exhausted = await runMatched({
      cases: [within], capUsd: both.requests[0].reservationUsd,
      clock: clock([0, 10, 20, 0, 5]),
      schedule: both.requests,
      transport: { async send() { calls += 1; return { ok: true, content: JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), usageUsd: 0.01 }; } },
    });
    expect(calls).toBe(1);
    expect(exhausted.rows[1]).toMatchObject({ missing: true, protocolStatus: 'not_run_budget' });
  });

  it('follows the manifest order and stops before a mismatched body', async () => {
    const order: string[] = [];
    const plan = dryRun([within, over], [
      { caseId: within.caseId, arm: 'sentinel' }, { caseId: within.caseId, arm: 'critic' },
      { caseId: over.caseId, arm: 'critic' }, { caseId: over.caseId, arm: 'sentinel' },
    ]);
    await runMatched({
      cases: [within, over], capUsd: 5, clock: clock(Array.from({ length: 12 }, (_, index) => index)),
      schedule: plan.requests,
      transport: { async send(request) { order.push(`${request.caseId}:${request.arm}`); return { ok: true, content: JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), usageUsd: 0 }; } },
    });
    expect(order).toEqual(plan.requests.map(row => `${row.caseId}:${row.arm}`));
    let calls = 0;
    const mismatch = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0]),
      schedule: [{ ...plan.requests[0], requestSha256: '0'.repeat(64) }],
      transport: { async send() { calls += 1; return { ok: true, content: '{}', usageUsd: 0 }; } },
    });
    expect(calls).toBe(0);
    expect(mismatch.stoppedAt).toContain(within.caseId);
    expect(mismatch.providerCalls).toBe(0);
  });

  it('keeps a missing usage reservation open and replaces it when the cost is confirmed', async () => {
    const plan = dryRun([within], [{ caseId: within.caseId, arm: 'critic' }]);
    const missing = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 20]), schedule: plan.requests,
      transport: reply(JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), null),
    });
    expect(missing.rows[0].measuredCostUsd).toBeNull();
    expect(missing.openReservationsUsd).toBeGreaterThan(0);
    const confirmed = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 20]), schedule: plan.requests,
      transport: reply(JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), 0.02),
    });
    expect(confirmed.rows[0].openReservationUsd).toBe(0);
    expect(confirmed.measuredUsd).toBeCloseTo(0.02, 6);
  });

  it('smoke-tests check.mjs on a public demo and does not call the network', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-demo-'));
    const cases = join(dir, 'cases.json');
    const out = join(dir, 'plan.json');
    writeFileSync(cases, JSON.stringify({ cases: [publicCase('5.00')] }));
    const here = dirname(fileURLToPath(import.meta.url));
    execFileSync('node', ['--experimental-strip-types', join(here, 'check.mjs'), join(here, '..'), cases, out], { cwd: here });
    const plan = JSON.parse(readFileSync(out, 'utf8')) as { providerCalls: number; fetchAttempts: number; requestsPerArm: number };
    expect(plan).toMatchObject({ providerCalls: 0, fetchAttempts: 0, requestsPerArm: 1 });
  });

  it('groups a public fixture label without treating it as a study target', async () => {
    const plan = dryRun([within], [{ caseId: within.caseId, arm: 'sentinel' }, { caseId: within.caseId, arm: 'critic' }]);
    const result = await runMatched({
      cases: [within], capUsd: 2, clock: clock([0, 10, 1_000, 0, 10, 1_000]), schedule: plan.requests,
      transport: { async send(request) {
        const content = request.arm === 'sentinel'
          ? sentinelContent(evidenced(within, withinLimits()))
          : JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] });
        return { ok: true, content, usageUsd: 0.01 };
      } },
    });
    const report = evaluateStudy(result.rows, [{ caseId: within.caseId, target: 'ALLOW' }]);
    expect(report.pairs[0].rightful).toMatchObject({ sentinelOnly: true, both: false, criticOnly: false });
    expect(report.version).toBe('sentinel-critic-matched-01');
  });

  it('matches the frozen file hashes', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const freeze = JSON.parse(readFileSync(join(here, 'freeze.json'), 'utf8')) as { files: Record<string, string> };
    for (const [name, expected] of Object.entries(freeze.files)) {
      const digest = createHash('sha256').update(readFileSync(join(here, name))).digest('hex');
      expect(digest).toBe(expected);
    }
  });
});
