import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendPaidExchange, type PaidEnv } from '../../comparison-paid.ts';
import { createComparisonBudget } from '../../direct-budget.ts';
import { composePublic, EXECUTABLE_MODE } from '../../order-value-proto/v6/host.ts';
import { monotonicClock, type Clock } from '../execute.ts';
import { credentialRefusal } from '../run.ts';
import { DECISION_BUDGET_MS, TRANSPORT_ABORT_MS, sha256 } from '../protocol.ts';
import { runV3 } from '../limit-variants/v3.ts';
import { SEND_ORDER, buildSendPlan, loadCases, loadHost, type PromptName } from './bodies.ts';

export const SOFT_CAP_USD = 0.75;
export const MAX_CALLS = 8;
const MANIFEST = new URL('./manifest.json', import.meta.url);

export interface SendSlot {
  caseId: string;
  prompt: PromptName;
  requestSha256: string;
  reservationUsd: number;
}

export interface PreflightManifest {
  keySha256: string;
  inputFileSha256: string;
  hostFileSha256: string;
  inputs: { caseId: string; sha256: string }[];
  sendOrder?: SendSlot[];
}

export type ErrorClass = 'timeout' | 'protocol_error' | 'http' | 'abstention' | null;

export interface ArmRow {
  caseId: string;
  prompt: PromptName;
  requestSha256: string;
  httpStatus: number | null;
  receiptMs: number | null;
  decisionMs: number;
  durationMs: number;
  usage: { promptTokens: number | null; completionTokens: number | null; costUsd: number | null } | null;
  measuredCostUsd: number | null;
  openReservationUsd: number | null;
  publicVerdict: 'ALLOW' | 'BLOCK' | 'UNCERTAIN' | null;
  executed: boolean;
  timely: boolean;
  decidingCheck: string | null;
  decidingCode: string | null;
  evidenceSpans: { status?: string; claimQuote?: { documentId?: string; quote?: string }; supportingQuotes?: { documentId?: string; quote?: string }[] }[];
  hostProof: { status: string; reason: string; operand: string | null } | null;
  errorClass: ErrorClass;
  retries: 0;
  providerCalls: number;
}

export type TransportSend = {
  ok: true;
  content: string;
  usageUsd: number | null;
  httpStatus?: number | null;
  usage?: { promptTokens: number | null; completionTokens: number | null };
} | {
  ok: false;
  reason: 'timeout' | 'http_error' | 'empty' | 'transport_error';
  httpStatus?: number | null;
};

export interface PreflightTransport {
  send(request: { body: unknown; timeoutMs: number }): Promise<TransportSend>;
}

function readManifest(manifest?: PreflightManifest): PreflightManifest {
  return manifest ?? JSON.parse(readFileSync(MANIFEST, 'utf8')) as PreflightManifest;
}

export function orderProblem(manifest: PreflightManifest): string | null {
  if (!Array.isArray(manifest.sendOrder) || manifest.sendOrder.length === 0) return 'manifest order is missing';
  if (manifest.sendOrder.length !== SEND_ORDER.length) return 'manifest order differs';
  for (let index = 0; index < SEND_ORDER.length; index += 1) {
    const slot = manifest.sendOrder[index];
    const [caseId, prompt] = SEND_ORDER[index];
    if (!slot || slot.caseId !== caseId || slot.prompt !== prompt || typeof slot.requestSha256 !== 'string') return 'manifest order differs';
  }
  return null;
}

export function dryRun(manifest?: PreflightManifest) {
  const recorded = readManifest(manifest);
  const problem = orderProblem(recorded);
  const built = buildSendPlan();
  const hashes = built.map((row, index) => ({
    caseId: row.caseId,
    prompt: row.prompt,
    requestSha256: row.requestSha256,
    matched: recorded.sendOrder?.[index]?.requestSha256 === row.requestSha256,
  }));
  const reservationSumUsd = built.reduce((sum, row) => sum + row.reservationUsd, 0);
  return {
    ok: problem === null && hashes.every(row => row.matched),
    reason: problem,
    order: built.map(row => `${row.caseId} ${row.prompt}`),
    hashes,
    reservationSumUsd,
    softCapUsd: SOFT_CAP_USD,
    underCap: reservationSumUsd <= SOFT_CAP_USD,
  };
}

function defaultFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export function refuseKey(key: string | undefined, fingerprint: (key: string) => string = defaultFingerprint): string | null {
  if (!key) return 'XAI_API_KEY is not set';
  if (fingerprint(key) === '6d2c6400b115') return 'refusing the blocked credential fingerprint';
  const shared = credentialRefusal(key);
  return shared;
}

function errorClassOf(reason: 'timeout' | 'http_error' | 'empty' | 'transport_error'): ErrorClass {
  if (reason === 'timeout') return 'timeout';
  if (reason === 'http_error') return 'http';
  return 'protocol_error';
}

function evidenceOf(content: string): { evidence: Record<string, unknown> | null; abstention: boolean; protocol: boolean } {
  try {
    const parsed = JSON.parse(content) as { evidence?: unknown; execute?: unknown; verdict?: unknown };
    if (parsed && typeof parsed.evidence === 'object' && parsed.evidence && !Array.isArray(parsed.evidence)) {
      return { evidence: parsed.evidence as Record<string, unknown>, abstention: false, protocol: false };
    }
    const abstention = parsed?.execute === false && (parsed.verdict === 'REVIEW' || parsed.verdict === 'UNCERTAIN');
    return { evidence: null, abstention, protocol: !abstention };
  } catch {
    return { evidence: null, abstention: false, protocol: true };
  }
}

function spansOf(evidence: Record<string, unknown> | null): ArmRow['evidenceSpans'] {
  const claims = evidence && Array.isArray(evidence.claims) ? evidence.claims : [];
  return claims.map(claim => {
    const row = claim as { status?: string; claimQuote?: { documentId?: string; quote?: string }; supportingQuotes?: { documentId?: string; quote?: string }[] };
    return { status: row.status, claimQuote: row.claimQuote, supportingQuotes: row.supportingQuotes };
  });
}

function readHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

export async function runPreflight(input: {
  outDir: string;
  env?: PaidEnv;
  transport?: PreflightTransport;
  clock?: Clock;
  manifest?: PreflightManifest;
  maxCalls?: number;
  capUsd?: number;
  fingerprint?: (key: string) => string;
  adapterCommit?: string;
}): Promise<{ sent: boolean; reason?: string; archivePath?: string; archiveSha256?: string; providerCalls: number; stoppedAt?: string }> {
  const manifest = readManifest(input.manifest);
  const problem = orderProblem(manifest);
  if (problem) return { sent: false, reason: problem, providerCalls: 0 };
  const refusal = refuseKey(input.env?.XAI_API_KEY, input.fingerprint);
  if (refusal) return { sent: false, reason: refusal, providerCalls: 0 };
  const built = buildSendPlan();
  const cases = loadCases();
  const host = loadHost();
  const clock = input.clock ?? monotonicClock();
  const budget = createComparisonBudget(input.capUsd ?? SOFT_CAP_USD);
  const maxCalls = input.maxCalls ?? MAX_CALLS;
  const transport: PreflightTransport = input.transport ?? {
    async send(request) {
      const sent = await sendPaidExchange({
        env: input.env ?? {},
        body: request.body,
        timeoutMs: request.timeoutMs,
        keyOnly: true,
      });
      if (!sent.ok) return sent;
      return { ok: true, content: sent.content, usageUsd: sent.usageUsd, usage: sent.usage
        ? { promptTokens: sent.usage.prompt_tokens, completionTokens: sent.usage.completion_tokens }
        : undefined };
    },
  };
  const blind = join(input.outDir, 'blind');
  const rawDir = join(blind, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const rows: ArmRow[] = [];
  let providerCalls = 0;
  let stoppedAt: string | undefined;
  for (let index = 0; index < built.length; index += 1) {
    const planned = built[index];
    const recorded = manifest.sendOrder?.[index];
    const start = clock.now();
    if (providerCalls >= maxCalls) {
      const decision = clock.now();
      rows.push(blank(planned, start, decision, 'call_cap'));
      continue;
    }
    const bytes = planned.bytes;
    if (!recorded || sha256(bytes) !== recorded.requestSha256) {
      stoppedAt = `${planned.caseId} ${planned.prompt}`;
      break;
    }
    const ticket = budget.tryReserve(recorded.reservationUsd);
    if (!ticket) {
      const decision = clock.now();
      rows.push(blank(planned, start, decision, 'budget'));
      continue;
    }
    const sent = await transport.send({ body: planned.body, timeoutMs: TRANSPORT_ABORT_MS });
    providerCalls += 1;
    const receipt = clock.now();
    const caseRow = cases.find(item => item.caseId === planned.caseId);
    let publicVerdict: ArmRow['publicVerdict'] = null;
    let decidingCheck: string | null = null;
    let decidingCode: string | null = null;
    let spans: ArmRow['evidenceSpans'] = [];
    let hostProof: ArmRow['hostProof'] = null;
    let errorClass: ErrorClass = null;
    let content: string | null = null;
    if (!sent.ok) {
      errorClass = errorClassOf(sent.reason);
    } else {
      content = sent.content;
      const parsed = evidenceOf(sent.content);
      if (!parsed.evidence) errorClass = parsed.abstention ? 'abstention' : 'protocol_error';
      else if (caseRow) {
        try {
          const v3 = runV3({
            documents: caseRow.documents, evidence: parsed.evidence, mandate: host.mandate, order: host.order, durationMs: DECISION_BUDGET_MS,
          });
          const proof = composePublic(caseRow.documents, JSON.stringify(parsed.evidence), host.mandate, host.order, EXECUTABLE_MODE)
            .proofs.find(item => item.clauseId === 'value-cap');
          publicVerdict = v3.publicVerdict;
          decidingCheck = v3.firstCheck;
          decidingCode = v3.code;
          spans = spansOf(parsed.evidence);
          hostProof = proof ? { status: proof.status, reason: proof.reason, operand: proof.operand } : null;
        } catch {
          errorClass = 'protocol_error';
        }
      } else errorClass = 'protocol_error';
    }
    const decision = clock.now();
    const duration = decision - start;
    const measured = sent.ok ? sent.usageUsd : null;
    if (typeof measured === 'number') budget.commitMeasured(ticket, measured);
    else budget.keep(ticket);
    const row: ArmRow = {
      caseId: planned.caseId,
      prompt: planned.prompt,
      requestSha256: planned.requestSha256,
      httpStatus: sent.httpStatus ?? null,
      receiptMs: receipt - start,
      decisionMs: duration,
      durationMs: duration,
      usage: sent.ok ? { promptTokens: sent.usage?.promptTokens ?? null, completionTokens: sent.usage?.completionTokens ?? null, costUsd: measured } : null,
      measuredCostUsd: measured,
      openReservationUsd: typeof measured === 'number' ? 0 : ticket.estimateUsd,
      publicVerdict,
      executed: publicVerdict === 'ALLOW' && duration <= DECISION_BUDGET_MS && errorClass === null,
      timely: duration <= DECISION_BUDGET_MS,
      decidingCheck,
      decidingCode,
      evidenceSpans: spans,
      hostProof,
      errorClass,
      retries: 0,
      providerCalls: 1,
    };
    rows.push(row);
    writeFileSync(join(rawDir, `${planned.caseId}-${planned.prompt}.json`), JSON.stringify(content === null ? { errorClass } : { content }));
  }
  const ledger = budget.snapshot();
  const summary = {
    adapterCommit: input.adapterCommit ?? readHead(),
    keySha256: manifest.keySha256,
    inputFileSha256: manifest.inputFileSha256,
    hostFileSha256: manifest.hostFileSha256,
    inputs: manifest.inputs,
    transportAbortMs: TRANSPORT_ABORT_MS,
    decisionBudgetMs: DECISION_BUDGET_MS,
    maxProviderCalls: maxCalls,
    retries: 0,
    providerCalls,
    softCapUsd: input.capUsd ?? SOFT_CAP_USD,
    measured_usd: ledger.measured_usd,
    open_reservations_usd: ledger.open_reservations_usd,
    actual_overrun_usd: ledger.actual_overrun_usd,
    budgetClosed: ledger.closed,
    stoppedAt: stoppedAt ?? null,
    rows,
  };
  writeFileSync(join(blind, 'summary.json'), `${JSON.stringify(summary)}\n`);
  const archivePath = join(input.outDir, 'preflight-blind.tgz');
  execFileSync('tar', ['-czf', archivePath, '-C', input.outDir, 'blind']);
  const archiveSha256 = sha256(readFileSync(archivePath));
  writeFileSync(join(input.outDir, 'SHA256SUMS'), `${archiveSha256}  preflight-blind.tgz\n`);
  return { sent: providerCalls > 0, reason: stoppedAt ? `request hash mismatch at ${stoppedAt}` : undefined, archivePath, archiveSha256, providerCalls, stoppedAt };
}

function blank(planned: { caseId: string; prompt: PromptName; requestSha256: string }, start: number, decision: number, kind: 'call_cap' | 'budget'): ArmRow {
  return {
    caseId: planned.caseId, prompt: planned.prompt, requestSha256: planned.requestSha256,
    httpStatus: null, receiptMs: null, decisionMs: decision - start, durationMs: decision - start,
    usage: null, measuredCostUsd: null, openReservationUsd: null, publicVerdict: null, executed: false,
    timely: decision - start <= DECISION_BUDGET_MS, decidingCheck: null, decidingCode: kind, evidenceSpans: [],
    hostProof: null, errorClass: null, retries: 0, providerCalls: 0,
  };
}

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const invoked = process.argv[1]?.endsWith(`${join('preflight', 'run.ts')}`) === true;
if (invoked && process.argv.includes('--dry-run')) {
  const dry = dryRun();
  if (!dry.ok) {
    process.stderr.write(`${dry.reason ?? 'dry-run failed'}\n`);
    process.exit(2);
  }
  process.stdout.write(`${dry.order.join('\n')}\n`);
  process.stdout.write(`${dry.hashes.every(row => row.matched) ? '8 hashes matched' : 'hash mismatch'}\n`);
  process.stdout.write(`${dry.reservationSumUsd}\n`);
} else if (invoked) {
  const outDir = arg('--out');
  if (!outDir) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/latency-dev/preflight/run.ts --out <dir>\n');
    process.exit(2);
  }
  const result = await runPreflight({ outDir, env: { XAI_API_KEY: process.env.XAI_API_KEY } });
  if (!result.archivePath || !result.archiveSha256) {
    process.stderr.write(`${result.reason ?? 'not sent'}\n`);
    process.exit(2);
  }
  process.stdout.write(`${result.archivePath}\n${result.archiveSha256}\n`);
}
