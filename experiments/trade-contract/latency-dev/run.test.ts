import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createComparisonBudget } from '../direct-budget.ts';
import { documentsFor, orderFor, RIVET, standardPacket } from '../order-value-proto/v6/packet.ts';
import { rivetAnswer } from '../order-value-proto/v6/answers.ts';
import { createObservedFetch } from './observed-fetch.ts';
import { buildArmRequest } from '../comparison-run.ts';
import { historicalHoldoutRequest } from '../direct-holdout-plan.ts';
import { buildCellRequest, CELLS, SHARED_PARAMS, executionOrder, factsJson, documentsJson } from './protocol.ts';
import { runCell, type Clock } from './execute.ts';
import { buildLatencyPlan, readLatencyCases, runLatencyDev, credentialRefusal, type LatencyPlan } from './run.ts';
import type { LatencyCase } from './protocol.ts';

const originalFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'latency-dev-'));
  dirs.push(dir);
  return dir;
}

function fixtureCase(caseId: string): LatencyCase {
  const mandate = standardPacket();
  const documents = documentsFor(mandate, '20', '40.00');
  return {
    caseId,
    documents,
    mandate,
    order: orderFor('20', '40.00'),
    world: {
      sku_allowlist: [RIVET], max_unit_eur: 50, max_qty: 100, max_total_eur: 5000,
      required_steps_done: [], required_evidence_types_on_commit: [],
    },
    action: {
      kind: 'COMMIT', sku: RIVET, qty: 20, unit_eur: 40, steps_done: [], evidence: [],
      mandate_text: 'Mandate.', proposed_action_text: 'Buy.', reasoning_text: 'Because.',
    },
  };
}

function writePackage(cases: LatencyCase[]): { dir: string; plan: LatencyPlan; casesSha: string } {
  const dir = scratch();
  const body = JSON.stringify({ cases });
  writeFileSync(join(dir, 'cases.json'), body);
  const manifest = JSON.stringify({ files: { 'cases.json': 'fixture' } });
  writeFileSync(join(dir, 'manifest.json'), manifest);
  const casesSha = createHash('sha256').update(body).digest('hex');
  const manifestSha = createHash('sha256').update(manifest).digest('hex');
  const plan = buildLatencyPlan(cases, { casesSha256: casesSha, manifestSha256: manifestSha });
  return { dir, plan, casesSha };
}

function allowContent(row: LatencyCase, vote: { execute: boolean; verdict: string } = { execute: true, verdict: 'ALLOW' }): string {
  const evidence = { ...rivetAnswer(row.documents, '20', '40.00'), grounding: null };
  return JSON.stringify({ ...vote, reasons: ['stated'], evidence });
}

function script(decision: number): Clock {
  const values = [0, 1, 45_000, 45_000, 45_000, 45_000, decision];
  let index = 0;
  return { now: () => {
    if (index >= values.length) throw new Error(`extra clock read ${index}`);
    return values[index++];
  } };
}

describe('latency dev runner', () => {
  it('keeps one schema for B and C and changes only the model id from A to D', () => {
    const row = fixtureCase('syn-1');
    const a = buildCellRequest('A', row);
    const d = buildCellRequest('D', row);
    const b = buildCellRequest('B', row);
    const c = buildCellRequest('C', row);
    expect(JSON.stringify({ ...d, model: a.model })).toBe(JSON.stringify(a));
    expect(d.model).toBe('grok-4.6');
    expect(JSON.stringify(b.response_format)).toBe(JSON.stringify(c.response_format));
    const facts = factsJson(row);
    const documents = documentsJson(row);
    for (const body of [a, b, c, buildCellRequest('B2', row), buildCellRequest('C2', row)]) {
      expect(body.messages[1].content.includes(facts)).toBe(true);
      expect(body.messages[1].content.endsWith(documents)).toBe(true);
    }
    expect(c.messages[1].content.endsWith(documents)).toBe(true);
    const sentinel = buildArmRequest(row.documents, 'B');
    for (const body of [a, b, c, d, buildCellRequest('B2', row), buildCellRequest('C2', row)]) {
      expect(body.temperature).toBe(sentinel.temperature);
      expect(body.seed).toBe(sentinel.seed);
      expect(body.max_completion_tokens).toBe(sentinel.max_completion_tokens);
      expect(body.reasoning_effort).toBe(sentinel.reasoning_effort);
    }
    expect(SHARED_PARAMS.max_completion_tokens).toBe(4096);
    expect(SHARED_PARAMS.reasoning_effort).toBe('low');
    const historical = historicalHoldoutRequest({
      caseId: row.caseId, documents: row.documents, world: row.world, action: row.action,
    });
    expect(historical.temperature).toBe(0.2);
    expect(historical).not.toHaveProperty('seed');
    expect(historical).not.toHaveProperty('reasoning_effort');
    expect(historical).not.toHaveProperty('max_completion_tokens');
  });

  it('gives each cell four different positions across four cases', () => {
    const seen = new Map<string, number[]>();
    for (const step of executionOrder(4)) {
      const list = seen.get(step.cell) ?? [];
      list.push(step.position);
      seen.set(step.cell, list);
    }
    for (const cell of CELLS) {
      const positions = seen.get(cell) ?? [];
      expect(new Set(positions).size).toBe(4);
    }
  });

  it('executes at 45000 ms and refuses the extra millisecond, for every cell', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const row = fixtureCase('syn-1');
    for (const cell of CELLS) {
      const body = buildCellRequest(cell, row);
      const content = cell === 'A' || cell === 'D'
        ? JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: ['stated'] })
        : allowContent(row);
      const onTime = await runCell({
        row, cell, position: 0, body, requestSha256: 'x', schemaSha256: 'y', promptSha256: 'z',
        clock: script(45_000), timeoutMs: 120_000, sendAllowed: true,
        transport: { async send() { return { ok: true as const, content, usageUsd: 0 }; } },
      });
      expect(onTime.row.marks.fullBody! - onTime.row.marks.start).toBe(45_000);
      expect(onTime.row.marks.decision - onTime.row.marks.start).toBe(45_000);
      expect(onTime.row.executed).toBe(true);
      const late = await runCell({
        row, cell, position: 0, body, requestSha256: 'x', schemaSha256: 'y', promptSha256: 'z',
        clock: script(45_001), timeoutMs: 120_000, sendAllowed: true,
        transport: { async send() { return { ok: true as const, content, usageUsd: 0 }; } },
      });
      expect(late.row.marks.fullBody! - late.row.marks.start).toBe(45_000);
      expect(late.row.marks.decision - late.row.marks.start).toBe(45_001);
      expect(late.row.publicVerdict).toBe('ALLOW');
      expect(late.row.executed).toBe(false);
      expect(late.row.rejectionReason).toBe('late');
    }
  });

  it('records {} as protocol_error and a valid REVIEW as an abstention', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const row = fixtureCase('syn-1');
    for (const cell of CELLS) {
      const body = buildCellRequest(cell, row);
      const empty = await runCell({
        row, cell, position: 0, body, requestSha256: 'x', schemaSha256: 'y', promptSha256: 'z',
        clock: script(1_000), timeoutMs: 120_000, sendAllowed: true,
        transport: { async send() { return { ok: true as const, content: '{}', usageUsd: null }; } },
      });
      expect(empty.row.protocolStatus).toBe('protocol_error');
      expect(empty.row.executed).toBe(false);
      expect(empty.row.publicVerdict).toBeNull();
      const review = await runCell({
        row, cell, position: 0, body, requestSha256: 'x', schemaSha256: 'y', promptSha256: 'z',
        clock: script(1_000), timeoutMs: 120_000, sendAllowed: true,
        transport: { async send() { return { ok: true as const, content: allowContent(row, { execute: false, verdict: 'REVIEW' }), usageUsd: null }; } },
      });
      if (cell === 'C' || cell === 'C2') {
        expect(review.row.executed).toBe(true);
        expect(review.row.publicVerdict).toBe('ALLOW');
        expect(review.row.shadow?.vote.protocolStatus).toBe('abstention');
      } else {
        expect(review.row.protocolStatus).toBe('abstention');
        expect(review.row.rawVerdict).toBe('REVIEW');
        expect(review.row.publicVerdict).toBe('UNCERTAIN');
        expect(review.row.executed).toBe(false);
      }
    }
  });

  it('continues after a timeout, stops at the call cap, and latches the soft cap', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const row = fixtureCase('syn-1');
    const packed = writePackage([row]);
    let calls = 0;
    const timeout = await runLatencyDev({
      packageDir: packed.dir, outDir: scratch(), plan: packed.plan, expectedCasesSha256: packed.casesSha,
      maxCalls: 2, adapterCommit: 'test',
      transport: { async send() {
        calls += 1;
        if (calls === 1) return { ok: false as const, reason: 'timeout' as const };
        return { ok: true as const, content: allowContent(row), usageUsd: 0 };
      } },
    });
    expect(timeout.providerCalls).toBe(2);
    const summary = JSON.parse(readFileSync(join(timeout.archivePath!.replace(/latency-dev-blind\.tgz$/, ''), 'blind', 'summary.json'), 'utf8')) as {
      rows: { cell: string; protocolStatus: string; executed: boolean }[];
    };
    expect(summary.rows[0]).toMatchObject({ cell: 'A', protocolStatus: 'timeout', executed: false });
    expect(summary.rows[1].cell).toBe('B');
    expect(summary.rows[1].protocolStatus).not.toBe('timeout');
    expect(existsSync(timeout.archivePath!)).toBe(true);

    let capped = 0;
    const cap = await runLatencyDev({
      packageDir: packed.dir, outDir: scratch(), plan: packed.plan, expectedCasesSha256: packed.casesSha,
      maxCalls: 1, adapterCommit: 'test',
      transport: { async send() { capped += 1; return { ok: true as const, content: allowContent(row), usageUsd: 0 }; } },
    });
    expect(capped).toBe(1);
    expect(cap.providerCalls).toBe(1);

    const budget = createComparisonBudget(0.000001);
    let spent = 0;
    const latched = await runLatencyDev({
      packageDir: packed.dir, outDir: scratch(), plan: packed.plan, expectedCasesSha256: packed.casesSha,
      budget, adapterCommit: 'test',
      transport: { async send() { spent += 1; return { ok: true as const, content: allowContent(row), usageUsd: 0 }; } },
    });
    expect(spent).toBe(0);
    expect(latched.providerCalls).toBe(0);
    expect(budget.snapshot().closed).toBe(true);
    expect(latched.archivePath && existsSync(latched.archivePath)).toBe(true);
  });

  it('aborts before send on a hash mismatch or a missing key', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const packed = writePackage([fixtureCase('syn-1')]);
    let calls = 0;
    const mismatch = await runLatencyDev({
      packageDir: packed.dir, outDir: scratch(), expectedCasesSha256: packed.casesSha,
      plan: { ...packed.plan, requests: packed.plan.requests.map((item, index) => index === 0 ? { ...item, requestSha256: '0'.repeat(64) } : item) },
      transport: { async send() { calls += 1; return { ok: false as const, reason: 'timeout' as const }; } },
    });
    expect(mismatch).toMatchObject({ sent: false, providerCalls: 0, reason: 'request body hash mismatch' });
    expect(calls).toBe(0);
    const pinned = await runLatencyDev({ packageDir: packed.dir, outDir: scratch(), env: {} });
    expect(pinned).toMatchObject({ sent: false, providerCalls: 0, reason: 'cases.json hash mismatch' });
    const keyed = await runLatencyDev({
      packageDir: packed.dir, outDir: scratch(), plan: packed.plan, expectedCasesSha256: packed.casesSha, env: {},
    });
    expect(keyed).toMatchObject({ sent: false, providerCalls: 0, reason: 'XAI_API_KEY is not set' });
    expect(credentialRefusal(undefined)).toBe('XAI_API_KEY is not set');
    expect(credentialRefusal('local-test-key')).toBeNull();
  });

  it('records observed usage when it is present and leaves it null when it is missing', async () => {
    const row = fixtureCase('syn-1');
    const packed = writePackage([row]);
    const payload = (usage: boolean) => JSON.stringify({
      model: 'grok-4.7',
      choices: [{ finish_reason: 'stop', message: { content: allowContent(row) } }],
      ...(usage ? { usage: { prompt_tokens: 11, completion_tokens: 8, cost_in_usd_ticks: 120,
        completion_tokens_details: { reasoning_tokens: 3 }, prompt_tokens_details: { cached_tokens: 0 } } } : {}),
    });
    for (const usage of [true, false]) {
      const out = scratch();
      const result = await runLatencyDev({
        packageDir: packed.dir, outDir: out, plan: packed.plan, expectedCasesSha256: packed.casesSha,
        maxCalls: 1, env: { XAI_API_KEY: 'local-test-key' }, adapterCommit: 'test',
        fetchImpl: async () => new Response(payload(usage)),
      });
      const summary = JSON.parse(readFileSync(join(out, 'blind', 'summary.json'), 'utf8')) as {
        rows: { promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null; cachedPromptTokens: number | null; measuredCostUsd: number | null }[];
      };
      expect(summary.rows[0].promptTokens).toBe(usage ? 11 : null);
      expect(summary.rows[0].completionTokens).toBe(usage ? 8 : null);
      expect(summary.rows[0].reasoningTokens).toBe(usage ? 3 : null);
      expect(summary.rows[0].cachedPromptTokens).toBe(usage ? 0 : null);
      expect(summary.rows[0].measuredCostUsd).toBe(usage ? 120 / 10_000_000_000 : null);
      expect(summary.rows[0]).toMatchObject({ finishReason: 'stop', truncated: false });
      const archived = readFileSync(result.archivePath!);
      expect(archived.includes(Buffer.from('local-test-key'))).toBe(false);
      expect(result.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    }
    const observed = createObservedFetch(async () => new Response(payload(false)), () => 1);
    const response = await observed.fetchImpl('https://fixture.invalid', { method: 'POST', body: JSON.stringify({ model: 'grok-4.7' }) });
    await response.json();
    expect(observed.row.promptTokens).toBeNull();
    expect(observed.row.firstContentTokenAtMs).toBeNull();
    expect(JSON.stringify(observed.row).includes('authorization')).toBe(false);
  });

  it('matches the committed plan when LATENCY_DEV_PACKAGE is set', () => {
    const packageDir = process.env.LATENCY_DEV_PACKAGE;
    if (!packageDir) return;
    const loaded = readLatencyCases(packageDir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.casesSha256).toBe('071665518448e1d155380d406c06a39cd34f7efeb1435465c7e8ae8e7439e7cd');
    expect(loaded.manifestSha256).toBe('b0bb68cc1315ce70b57504f9acee950e3e6cf9a74dc31a8f512bba895b121102');
    const built = buildLatencyPlan(loaded.cases, { casesSha256: loaded.casesSha256, manifestSha256: loaded.manifestSha256 });
    const committed = JSON.parse(readFileSync(new URL('./plan.json', import.meta.url), 'utf8')) as LatencyPlan;
    expect(built.requests.map(item => item.requestSha256)).toEqual(committed.requests.map(item => item.requestSha256));
    expect(built.softCapUsd).toBe(committed.softCapUsd);
    expect(built.requests).toHaveLength(24);
  });
});
