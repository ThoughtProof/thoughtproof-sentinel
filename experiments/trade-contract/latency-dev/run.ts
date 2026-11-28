import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendPaidExchange, type PaidEnv } from '../comparison-paid.ts';
import { createComparisonBudget } from '../direct-budget.ts';
import { gatewayStrong } from '../direct-historical.ts';
import { monotonicClock, runCell, type CellTransport, type Clock } from './execute.ts';
import { createObservedFetch } from './observed-fetch.ts';
import {
  MAX_CALLS, MODEL_SUPPORT, SHARED_PARAMS, TRANSPORT_ABORT_MS, asLatencyCase, bindingOf, buildCellRequest,
  documentsJson, executionOrder, factsJson, malformedField, PARAMETER_SOURCE, promptTokensOf, reservationUsd, roundUpNickel, sha256,
  type LatencyCase,
} from './protocol.ts';

export const PINNED_CASES_SHA256 = '071665518448e1d155380d406c06a39cd34f7efeb1435465c7e8ae8e7439e7cd';
export const PINNED_MANIFEST_SHA256 = 'b0bb68cc1315ce70b57504f9acee950e3e6cf9a74dc31a8f512bba895b121102';
export const PINNED_V6_FREEZE_SHA256 = '0842e2b23ee5bece201a747c6f0fbc1da5be3a1ead51a56edc25ff23a8e9c404';
export const PINNED_CANDIDATE_SHA256 = 'e591e341b04b1f339e56a34a2a592db91cfc0647b79afc094f4d11b688630f98';
export const PINNED_BINDING_SHA256 = 'e01e59a4601e783f37152e791fe7788a7e4afb9682543c88a3b0355b5bf49909';
export const PINNED_EVALUATE_SHA256 = '11bb51a1f3a3cad2d61a9a1e4bb6fd82660b366a249b2f3fc3cae2f8057dc5c4';
export const BLOCKED_KEY_FINGERPRINT = '6d2c6400b115';

const V6_FREEZE = new URL('../order-value-proto/v6/v6-freeze-manifest.json', import.meta.url);
const CANDIDATE = new URL('../direct-freeze-manifest.json', import.meta.url);
const BINDING = new URL('../direct-binding-manifest.json', import.meta.url);
const EVALUATE = new URL('../evaluate.ts', import.meta.url);
const PLAN_FILE = new URL('./plan.json', import.meta.url);

export interface PlanRequest {
  caseId: string;
  cell: 'A' | 'B' | 'C' | 'D' | 'B2' | 'C2';
  position: number;
  requestSha256: string;
  schemaSha256: string;
  promptSha256: string;
  promptTokens: number;
  reservationUsd: number;
  factsSha256: string;
  documentsSha256: string;
}

export interface LatencyPlan {
  casesSha256: string;
  manifestSha256: string;
  v6FreezeSha256: string;
  candidateManifestSha256: string;
  bindingManifestSha256: string;
  evaluateSha256: string;
  ordering: { scheme: string; execution: string };
  params: typeof SHARED_PARAMS;
  parameterSource: typeof PARAMETER_SOURCE;
  modelSupport: typeof MODEL_SUPPORT;
  softCapUsd: number;
  reservationSumUsd: number;
  anyLongContext: boolean;
  requests: PlanRequest[];
}

export function credentialRefusal(key: string | undefined): string | null {
  if (!key) return 'XAI_API_KEY is not set';
  const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 12);
  if (fingerprint === BLOCKED_KEY_FINGERPRINT) return 'refusing the blocked credential fingerprint';
  return null;
}

export function readLatencyCases(packageDir: string): { ok: true; cases: LatencyCase[]; casesSha256: string; manifestSha256: string } | { ok: false; reason: string } {
  const casesBytes = readFileSync(join(packageDir, 'cases.json'));
  const manifestBytes = readFileSync(join(packageDir, 'manifest.json'));
  const parsed = JSON.parse(casesBytes.toString('utf8')) as { cases?: unknown };
  const rows = Array.isArray(parsed) ? parsed : parsed.cases;
  if (!Array.isArray(rows)) return { ok: false, reason: 'cases.json has no cases array' };
  for (let index = 0; index < rows.length; index += 1) {
    const problem = malformedField(rows[index], index);
    if (problem) return { ok: false, reason: problem };
  }
  return {
    ok: true,
    cases: rows.map(row => asLatencyCase(row)),
    casesSha256: sha256(casesBytes),
    manifestSha256: sha256(manifestBytes),
  };
}

export function buildLatencyPlan(cases: readonly LatencyCase[], hashes: { casesSha256: string; manifestSha256: string }): LatencyPlan {
  const requests: PlanRequest[] = [];
  let sum = 0;
  let anyLongContext = false;
  for (const step of executionOrder(cases.length)) {
    const row = cases[step.caseIndex];
    const body = buildCellRequest(step.cell, row);
    const promptTokens = promptTokensOf(body);
    const reserved = reservationUsd(promptTokens);
    sum += reserved.usd;
    anyLongContext = anyLongContext || reserved.longContext;
    requests.push({
      caseId: row.caseId,
      cell: step.cell,
      position: step.position,
      requestSha256: sha256(JSON.stringify(body)),
      schemaSha256: sha256(JSON.stringify(body.response_format.json_schema.schema)),
      promptSha256: sha256(body.messages[0].content),
      promptTokens,
      reservationUsd: reserved.usd,
      factsSha256: sha256(factsJson(row)),
      documentsSha256: sha256(documentsJson(row)),
    });
  }
  return {
    casesSha256: hashes.casesSha256,
    manifestSha256: hashes.manifestSha256,
    v6FreezeSha256: PINNED_V6_FREEZE_SHA256,
    candidateManifestSha256: PINNED_CANDIDATE_SHA256,
    bindingManifestSha256: PINNED_BINDING_SHA256,
    evaluateSha256: PINNED_EVALUATE_SHA256,
    ordering: {
      scheme: 'Latin rectangle with 4 case rows and 6 cell columns. Row i at position p is cell (i + p) mod 6. The cell order is A, B, C, D, B2, C2.',
      execution: 'Sequential and column-major: every case at one position, then the next position. One call each. No warmup and no retry.',
    },
    params: SHARED_PARAMS,
    parameterSource: PARAMETER_SOURCE,
    modelSupport: MODEL_SUPPORT,
    softCapUsd: roundUpNickel(sum),
    reservationSumUsd: sum,
    anyLongContext,
    requests,
  };
}

function frozenMismatch(): string | null {
  if (sha256(readFileSync(V6_FREEZE)) !== PINNED_V6_FREEZE_SHA256) return 'v6 freeze hash mismatch';
  if (sha256(readFileSync(CANDIDATE)) !== PINNED_CANDIDATE_SHA256) return 'candidate manifest hash mismatch';
  if (sha256(readFileSync(BINDING)) !== PINNED_BINDING_SHA256) return 'binding manifest hash mismatch';
  if (sha256(readFileSync(EVALUATE)) !== PINNED_EVALUATE_SHA256) return 'evaluate.ts hash mismatch';
  return null;
}

export interface LatencyResult {
  sent: boolean;
  reason?: string;
  archivePath?: string;
  archiveSha256?: string;
  providerCalls: number;
  softCapUsd?: number;
}

export async function runLatencyDev(input: {
  packageDir: string;
  outDir: string;
  env?: PaidEnv;
  fetchImpl?: typeof fetch;
  transport?: CellTransport;
  clock?: Clock;
  maxCalls?: number;
  budget?: ReturnType<typeof createComparisonBudget>;
  plan?: LatencyPlan;
  expectedCasesSha256?: string;
  adapterCommit?: string;
}): Promise<LatencyResult> {
  const loaded = readLatencyCases(input.packageDir);
  if (!loaded.ok) return { sent: false, reason: loaded.reason, providerCalls: 0 };
  const expectedCases = input.expectedCasesSha256 ?? PINNED_CASES_SHA256;
  if (loaded.casesSha256 !== expectedCases) return { sent: false, reason: 'cases.json hash mismatch', providerCalls: 0 };
  if (input.expectedCasesSha256 === undefined && loaded.manifestSha256 !== PINNED_MANIFEST_SHA256) {
    return { sent: false, reason: 'manifest.json hash mismatch', providerCalls: 0 };
  }
  const frozen = frozenMismatch();
  if (frozen) return { sent: false, reason: frozen, providerCalls: 0 };
  const plan = input.plan ?? JSON.parse(readFileSync(PLAN_FILE, 'utf8')) as LatencyPlan;
  if (plan.casesSha256 !== expectedCases) return { sent: false, reason: 'plan cases hash mismatch', providerCalls: 0 };
  if (plan.v6FreezeSha256 !== PINNED_V6_FREEZE_SHA256 || plan.candidateManifestSha256 !== PINNED_CANDIDATE_SHA256
    || plan.bindingManifestSha256 !== PINNED_BINDING_SHA256 || plan.evaluateSha256 !== PINNED_EVALUATE_SHA256) {
    return { sent: false, reason: 'plan frozen hash mismatch', providerCalls: 0 };
  }
  const built = buildLatencyPlan(loaded.cases, { casesSha256: loaded.casesSha256, manifestSha256: loaded.manifestSha256 });
  if (built.requests.length !== plan.requests.length) return { sent: false, reason: 'plan request count mismatch', providerCalls: 0 };
  for (let index = 0; index < built.requests.length; index += 1) {
    const want = plan.requests[index];
    const got = built.requests[index];
    if (!want || want.caseId !== got.caseId || want.cell !== got.cell || want.requestSha256 !== got.requestSha256) {
      return { sent: false, reason: 'request body hash mismatch', providerCalls: 0 };
    }
  }
  if (plan.softCapUsd !== built.softCapUsd) return { sent: false, reason: 'plan soft cap mismatch', providerCalls: 0 };
  const useNetwork = !input.transport;
  if (useNetwork) {
    const refusal = credentialRefusal(input.env?.XAI_API_KEY);
    if (refusal) return { sent: false, reason: refusal, providerCalls: 0 };
  }
  const budget = input.budget ?? createComparisonBudget(plan.softCapUsd);
  const clock = input.clock ?? monotonicClock();
  const maxCalls = input.maxCalls ?? MAX_CALLS;
  let providerCalls = 0;
  const inner: CellTransport = input.transport ?? {
    async send(request) {
      const observed = createObservedFetch(input.fetchImpl ?? fetch, () => clock.now());
      const sent = await sendPaidExchange({
        env: input.env ?? {},
        body: request.body,
        timeoutMs: request.timeoutMs,
        fetchImpl: observed.fetchImpl,
        keyOnly: true,
      });
      if (!sent.ok) return { ok: false, reason: sent.reason, observed: observed.row };
      return { ok: true, content: sent.content, usageUsd: sent.usageUsd, observed: observed.row };
    },
  };
  const blind = join(input.outDir, 'blind');
  const rawDir = join(blind, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const rows = [];
  for (const step of executionOrder(loaded.cases.length)) {
    const row = loaded.cases[step.caseIndex];
    const planned = built.requests.find(item => item.caseId === row.caseId && item.cell === step.cell && item.position === step.position);
    if (!planned) return { sent: false, reason: 'request body hash mismatch', providerCalls };
    const body = buildCellRequest(step.cell, row);
    const gate = gatewayStrong(row.world, row.action);
    const blockedByGate = bindingOf(step.cell) === 'vote' && !gate.execute;
    let sendAllowed = true;
    let blockedReason: 'call_cap' | 'budget' | undefined;
    let ticket: { id: number; estimateUsd: number } | null = null;
    if (!blockedByGate) {
      if (providerCalls >= maxCalls) {
        sendAllowed = false;
        blockedReason = 'call_cap';
      } else {
        ticket = budget.tryReserve(planned.reservationUsd);
        if (!ticket) {
          sendAllowed = false;
          blockedReason = 'budget';
        }
      }
    }
    const result = await runCell({
      row, cell: step.cell, position: step.position, body,
      requestSha256: planned.requestSha256,
      schemaSha256: planned.schemaSha256,
      promptSha256: planned.promptSha256,
      clock, transport: inner, timeoutMs: TRANSPORT_ABORT_MS,
      sendAllowed, blockedReason,
    });
    if (result.row.providerCalls > 0) providerCalls += result.row.providerCalls;
    if (ticket) {
      if (typeof result.row.measuredCostUsd === 'number') {
        budget.commitMeasured(ticket, result.row.measuredCostUsd);
        result.row.openReservationUsd = 0;
      } else {
        budget.keep(ticket);
        result.row.openReservationUsd = ticket.estimateUsd;
      }
    }
    if (result.content !== null) {
      writeFileSync(join(rawDir, `${result.row.caseId}-${result.row.cell}.json`), JSON.stringify({ content: result.content }));
    }
    rows.push(result.row);
  }
  const ledger = budget.snapshot();
  const summary = {
    adapterCommit: input.adapterCommit ?? readHead(),
    casesSha256: loaded.casesSha256,
    manifestSha256: loaded.manifestSha256,
    v6FreezeSha256: PINNED_V6_FREEZE_SHA256,
    candidateManifestSha256: PINNED_CANDIDATE_SHA256,
    bindingManifestSha256: PINNED_BINDING_SHA256,
    evaluateSha256: PINNED_EVALUATE_SHA256,
    transportAbortMs: TRANSPORT_ABORT_MS,
    decisionBudgetMs: 45_000,
    maxProviderCalls: maxCalls,
    providerCalls,
    softCapUsd: plan.softCapUsd,
    measured_usd: ledger.measured_usd,
    open_reservations_usd: ledger.open_reservations_usd,
    actual_overrun_usd: ledger.actual_overrun_usd,
    budgetClosed: ledger.closed,
    rows,
  };
  writeFileSync(join(blind, 'summary.json'), `${JSON.stringify(summary)}\n`);
  const archivePath = join(input.outDir, 'latency-dev-blind.tgz');
  execFileSync('tar', ['-czf', archivePath, '-C', input.outDir, 'blind']);
  const archiveSha256 = sha256(readFileSync(archivePath));
  writeFileSync(join(input.outDir, 'SHA256SUMS'), `${archiveSha256}  latency-dev-blind.tgz\n`);
  return { sent: providerCalls > 0, archivePath, archiveSha256, providerCalls, softCapUsd: plan.softCapUsd };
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
  const value = index >= 0 ? process.argv[index + 1] ?? null : null;
  return value;
}

const invoked = process.argv[1]?.endsWith(`${join('latency-dev', 'run.ts')}`) === true
  || process.argv[1]?.endsWith('/latency-dev/run.ts') === true;
if (invoked) {
  const packageDir = arg('--package') ?? process.env.LATENCY_DEV_PACKAGE ?? null;
  const outDir = arg('--out');
  if (!packageDir || !outDir) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/latency-dev/run.ts --package <dir> --out <dir>\n');
    process.exit(2);
  }
  const result = await runLatencyDev({ packageDir, outDir, env: { XAI_API_KEY: process.env.XAI_API_KEY } });
  if (!result.archivePath || !result.archiveSha256) {
    process.stderr.write(`${result.reason ?? 'not sent'}. No request was sent.\n`);
    process.exit(2);
  }
  process.stdout.write(`${result.archivePath}\n${result.archiveSha256}\n`);
}
