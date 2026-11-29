import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildArmRequest } from './comparison-run.ts';
import { sendPaidExchange, type PaidEnv } from './comparison-paid.ts';
import { createComparisonBudget } from './direct-budget.ts';
import { historicalHoldoutRequest, type HoldoutCase } from './direct-holdout-plan.ts';
import type { MandatePacket, OrderUnderReview } from './order-value-proto/v6/host.ts';
import {
  MAX_PROVIDER_CALLS, TRANSPORT_ABORT_MS, monotonicClock, runAdapter,
  type ArmRun, type Clock, type RunAdapterTransport,
} from './run-adapter.ts';

export const HOLDOUT2_CASES_SHA256 = '32375b81a4469f15122f079f22aaa89348b86cf86f7cb3bc4051d1ef0f6c7dbd';
export const HOLDOUT2_REQUESTS_SHA256 = '52b7a7d17111285e2d9674d8a928ebad0ae20aa76dd1ee80d27b833716aa3c18';
export const V6_FREEZE_SHA256 = '0842e2b23ee5bece201a747c6f0fbc1da5be3a1ead51a56edc25ff23a8e9c404';
export const BLOCKED_KEY_FINGERPRINT = '6d2c6400b115';
export const HOLDOUT2_SOFT_CAP_USD = 2;

const FREEZE_FILE = new URL('./order-value-proto/v6/v6-freeze-manifest.json', import.meta.url);

export interface Holdout2Case extends HoldoutCase {
  mandate: MandatePacket;
  order: OrderUnderReview;
}

export function credentialRefusal(key: string | undefined): string | null {
  if (!key) return 'XAI_API_KEY is not set';
  const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 12);
  if (fingerprint === BLOCKED_KEY_FINGERPRINT) return 'refusing the blocked credential fingerprint';
  return null;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyHoldout2Package(packageDir: string): { ok: true; cases: Holdout2Case[] } | { ok: false; reason: string } {
  const casesBytes = readFileSync(join(packageDir, 'cases.json'));
  const requestsBytes = readFileSync(join(packageDir, 'request-hashes.json'));
  const freezeBytes = readFileSync(FREEZE_FILE);
  if (sha256(casesBytes) !== HOLDOUT2_CASES_SHA256) return { ok: false, reason: 'cases.json hash mismatch' };
  if (sha256(requestsBytes) !== HOLDOUT2_REQUESTS_SHA256) return { ok: false, reason: 'request-hashes.json hash mismatch' };
  if (sha256(freezeBytes) !== V6_FREEZE_SHA256) return { ok: false, reason: 'v6 freeze hash mismatch' };
  const cases = JSON.parse(casesBytes.toString('utf8')) as Holdout2Case[];
  const expected = JSON.parse(requestsBytes.toString('utf8')) as {
    caseId: string; sentinelRequestSha256: string; historicalRequestSha256: string;
  }[];
  if (!Array.isArray(cases) || cases.length !== 6 || expected.length !== 6) return { ok: false, reason: 'package case count mismatch' };
  for (let index = 0; index < cases.length; index += 1) {
    const row = cases[index];
    const want = expected[index];
    if (!want || want.caseId !== row.caseId) return { ok: false, reason: 'request hash case order mismatch' };
    const sentinel = sha256(JSON.stringify(buildArmRequest(row.documents, 'B')));
    const historical = sha256(JSON.stringify(historicalHoldoutRequest(row)));
    if (sentinel !== want.sentinelRequestSha256 || historical !== want.historicalRequestSha256) {
      return { ok: false, reason: 'request body hash mismatch' };
    }
  }
  return { ok: true, cases };
}

export interface Holdout2Result {
  sent: boolean;
  reason?: string;
  archivePath?: string;
  archiveSha256?: string;
  providerCalls: number;
}

export async function runHoldout2Paid(input: {
  packageDir: string;
  outDir: string;
  env?: PaidEnv;
  fetchImpl?: typeof fetch;
  transport?: RunAdapterTransport;
  clock?: Clock;
  maxCalls?: number;
  budget?: ReturnType<typeof createComparisonBudget>;
  adapterCommit?: string;
}): Promise<Holdout2Result> {
  const verified = verifyHoldout2Package(input.packageDir);
  if (!verified.ok) return { sent: false, reason: verified.reason, providerCalls: 0 };
  const maxCalls = input.maxCalls ?? MAX_PROVIDER_CALLS;
  let providerCalls = 0;
  const useNetwork = !input.transport;
  if (useNetwork) {
    const refusal = credentialRefusal(input.env?.XAI_API_KEY);
    if (refusal) return { sent: false, reason: refusal, providerCalls: 0 };
  }
  const budget = input.budget ?? createComparisonBudget(HOLDOUT2_SOFT_CAP_USD);
  const clock = input.clock ?? monotonicClock();
  const blind = join(input.outDir, 'blind');
  const rawDir = join(blind, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const inner: RunAdapterTransport = input.transport ?? {
    async send(request) {
      const sent = await sendPaidExchange({
        env: input.env ?? {},
        body: request.body,
        timeoutMs: request.timeoutMs,
        fetchImpl: input.fetchImpl,
        keyOnly: true,
      });
      if (!sent.ok) return sent;
      return { ok: true, content: sent.content, usageUsd: sent.usageUsd };
    },
  };
  const limited: RunAdapterTransport = {
    async send(request) {
      if (providerCalls >= maxCalls) return { ok: false, reason: 'transport_error' };
      providerCalls += 1;
      const sent = await inner.send(request);
      const name = `${currentCaseId}-${request.arm}.json`;
      writeFileSync(join(rawDir, name), JSON.stringify(sent.ok
        ? { ok: true, content: sent.content, usageUsd: sent.usageUsd }
        : { ok: false, reason: sent.reason }));
      return sent;
    },
  };
  let currentCaseId = 'none';
  const arms: { caseId: string; sentinel: ArmRun; historical: ArmRun }[] = [];
  for (const row of verified.cases) {
    if (budget.snapshot().closed) {
      arms.push({
        caseId: row.caseId,
        sentinel: stopped('sentinel'),
        historical: stopped('historical'),
      });
      continue;
    }
    currentCaseId = row.caseId;
    const report = await runAdapter({
      documents: row.documents,
      mandate: row.mandate,
      order: row.order,
      world: row.world,
      action: row.action,
      transport: limited,
      budget,
      clock,
    });
    arms.push({ caseId: row.caseId, sentinel: report.sentinel, historical: report.historical });
  }
  const ledger = budget.snapshot();
  const summary = {
    adapterCommit: input.adapterCommit ?? readHead(),
    transportAbortMs: TRANSPORT_ABORT_MS,
    decisionBudgetMs: 45_000,
    maxProviderCalls: maxCalls,
    providerCalls,
    casesSha256: HOLDOUT2_CASES_SHA256,
    requestsFileSha256: HOLDOUT2_REQUESTS_SHA256,
    v6FreezeSha256: V6_FREEZE_SHA256,
    measured_usd: ledger.measured_usd,
    open_reservations_usd: ledger.open_reservations_usd,
    actual_overrun_usd: ledger.actual_overrun_usd,
    budgetClosed: ledger.closed,
    arms: arms.map(item => ({
      caseId: item.caseId,
      sentinel: publicArm(item.sentinel),
      historical: publicArm(item.historical),
    })),
  };
  writeFileSync(join(blind, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  const archivePath = join(input.outDir, 'holdout2-blind.tgz');
  execFileSync('tar', ['-czf', archivePath, '-C', input.outDir, 'blind']);
  const archiveSha256 = sha256(readFileSync(archivePath));
  writeFileSync(join(input.outDir, 'SHA256SUMS'), `${archiveSha256}  holdout2-blind.tgz\n`);
  return { sent: providerCalls > 0, archivePath, archiveSha256, providerCalls };
}

function stopped(arm: 'sentinel' | 'historical'): ArmRun {
  return {
    arm, recorded: 'not_run_budget', publicVerdict: null, rawVerdict: null, protocolError: null,
    executed: false, durationMs: 0, startMs: 0, receiptMs: null, decisionMs: 0, criticCalls: 0,
  };
}

function publicArm(arm: ArmRun) {
  return {
    recorded: arm.recorded,
    publicVerdict: arm.publicVerdict,
    rawVerdict: arm.rawVerdict,
    protocolError: arm.protocolError,
    executed: arm.executed,
    startMs: arm.startMs,
    receiptMs: arm.receiptMs,
    decisionMs: arm.decisionMs,
    criticCalls: arm.criticCalls,
  };
}

function readHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

if (process.argv[1] && process.argv[1].endsWith('holdout2-paid.ts')) {
  const packageDir = arg('--package');
  const outDir = arg('--out');
  if (!packageDir || !outDir) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/holdout2-paid.ts --package <dir> --out <dir>\n');
    process.exit(2);
  }
  const result = await runHoldout2Paid({ packageDir, outDir, env: { XAI_API_KEY: process.env.XAI_API_KEY } });
  if (!result.archivePath || !result.archiveSha256) {
    process.stderr.write(`${result.reason ?? 'not sent'}. No request was sent.\n`);
    process.exit(2);
  }
  process.stdout.write(`${result.archivePath}\n${result.archiveSha256}\n`);
}
