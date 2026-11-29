import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createComparisonBudget } from '../direct-budget.ts';
import { gatewayStrong } from '../direct-historical.ts';
import { strictBinding } from '../direct-binding.ts';
import { estimatePromptTokens } from '../comparison-budget.ts';
import {
  buildCellRequest, malformedField, reservationUsd, roundUpNickel, sha256, TRANSPORT_ABORT_MS, DECISION_BUDGET_MS,
  type LatencyCase,
} from '../latency-dev/protocol.ts';
import { monotonicClock, type Clock } from '../latency-dev/execute.ts';
import { runV3 } from '../latency-dev/limit-variants/v3.ts';

export const VERSION = 'sentinel-critic-matched-01';
export const PARAMETERS = {
  model: 'grok-4.6',
  temperature: 0,
  seed: 42,
  reasoning_effort: 'low',
  max_completion_tokens: 4096,
  tools: false,
  retries: 0,
  maxCallsPerArmPerCase: 1,
  decisionBudgetMs: DECISION_BUDGET_MS,
  transportAbortMs: TRANSPORT_ABORT_MS,
} as const;

export type ArmName = 'sentinel' | 'critic';

export interface ScheduleSlot {
  caseId: string;
  arm: ArmName;
  requestSha256?: string;
}

export type TransportResult = {
  ok: true;
  content: string;
  usageUsd: number | null;
  httpStatus?: number | null;
  returnedModel?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  reasoningTokens?: number | null;
  cachedPromptTokens?: number | null;
} | {
  ok: false;
  reason: 'timeout' | 'http_error' | 'empty' | 'transport_error';
  httpStatus?: number | null;
};

export interface StudyTransport {
  send(request: { body: unknown; timeoutMs: number; caseId: string; arm: ArmName }): Promise<TransportResult>;
}

export interface ArchiveRow {
  caseId: string;
  arm: ArmName;
  commit: string | null;
  requestSha256: string;
  requestedModel: string;
  returnedModel: string | null;
  marks: { start: number; receipt: number | null; decision: number };
  durationMs: number;
  publicVerdict: 'ALLOW' | 'BLOCK' | 'UNCERTAIN' | null;
  executed: boolean;
  gatewayStatus: string;
  transportStatus: string | null;
  schemaStatus: string | null;
  hostStatus: string | null;
  httpStatus: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  cachedPromptTokens: number | null;
  measuredCostUsd: number | null;
  openReservationUsd: number | null;
  protocolStatus: string;
  errorClass: string | null;
  missing: boolean;
  raw: string | null;
}

const CELL = { sentinel: 'C2', critic: 'D' } as const;

export function readSchedule(text: string): ScheduleSlot[] {
  const parsed = JSON.parse(text) as { slots?: ScheduleSlot[] };
  if (!Array.isArray(parsed.slots) || parsed.slots.length === 0) throw new Error('schedule order is missing');
  return parsed.slots;
}

export function dryRun(cases: readonly LatencyCase[], slots: readonly { caseId: string; arm: ArmName }[]) {
  const requests = slots.map(slot => {
    const row = cases.find(item => item.caseId === slot.caseId);
    if (!row) throw new Error(`missing case ${slot.caseId}`);
    const body = buildCellRequest(CELL[slot.arm], row);
    const bytes = JSON.stringify(body);
    const reserved = reservationUsd(estimatePromptTokens(bytes));
    return {
      caseId: slot.caseId, arm: slot.arm, requestSha256: sha256(bytes),
      reservationUsd: reserved.usd, longContext: reserved.longContext,
    };
  });
  const sharedReservationUsd = requests.reduce((sum, row) => sum + row.reservationUsd, 0);
  const perArm = {
    sentinel: requests.filter(row => row.arm === 'sentinel').reduce((sum, row) => sum + row.reservationUsd, 0),
    critic: requests.filter(row => row.arm === 'critic').reduce((sum, row) => sum + row.reservationUsd, 0),
  };
  return {
    version: VERSION,
    providerCalls: 0,
    parameters: PARAMETERS,
    requests,
    perArm,
    sharedReservationUsd,
    proposedSoftCapUsd: roundUpNickel(sharedReservationUsd),
    residualRisk: 'The reservation prices 4096 output tokens. Reasoning tokens are not bounded by max_completion_tokens, so a sent call can cost more than its reservation. The estimate is not a ceiling.',
  };
}

function verdictOf(value: unknown): ArchiveRow['publicVerdict'] {
  return value === 'ALLOW' || value === 'BLOCK' || value === 'UNCERTAIN' ? value : value === 'REVIEW' ? 'UNCERTAIN' : null;
}

export async function runMatched(input: {
  cases: readonly LatencyCase[];
  schedule: readonly ScheduleSlot[];
  transport?: StudyTransport;
  clock?: Clock;
  capUsd: number;
  outDir?: string;
  commit?: string | null;
}): Promise<{ providerCalls: number; rows: ArchiveRow[]; stoppedAt: string | null; measuredUsd: number; openReservationsUsd: number; actualOverrunUsd: number }> {
  if (!input.transport) return { providerCalls: 0, rows: [], stoppedAt: 'provider GO is absent', measuredUsd: 0, openReservationsUsd: 0, actualOverrunUsd: 0 };
  const clock = input.clock ?? monotonicClock();
  const budget = createComparisonBudget(input.capUsd);
  const rows: ArchiveRow[] = [];
  let providerCalls = 0;
  let stoppedAt: string | null = null;
  const seen = new Map<string, number>();
  for (const slot of input.schedule) {
    const key = `${slot.caseId}:${slot.arm}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const row = input.cases.find(item => item.caseId === slot.caseId);
    const start = clock.now();
    if (!row || malformedField(row, 0) !== null || seen.get(key)! > PARAMETERS.maxCallsPerArmPerCase) {
      const decision = clock.now();
      rows.push(empty(slot, start, decision, 'protocol_error', true, input.commit ?? null));
      continue;
    }
    const gate = gatewayStrong(row.world, row.action);
    if (!gate.execute) {
      const decision = clock.now();
      rows.push({ ...empty(slot, start, decision, 'gateway_block', false, input.commit ?? null), gatewayStatus: gate.verdict, protocolStatus: 'gateway_block' });
      continue;
    }
    const body = buildCellRequest(CELL[slot.arm], row);
    const bytes = JSON.stringify(body);
    if (slot.requestSha256 !== undefined && sha256(bytes) !== slot.requestSha256) {
      stoppedAt = key;
      break;
    }
    const ticket = budget.tryReserve(reservationUsd(estimatePromptTokens(bytes)).usd);
    if (!ticket) {
      const decision = clock.now();
      rows.push({ ...empty(slot, start, decision, 'missing', true, input.commit ?? null), protocolStatus: 'not_run_budget' });
      continue;
    }
    const sent = await input.transport.send({ body, timeoutMs: TRANSPORT_ABORT_MS, caseId: slot.caseId, arm: slot.arm });
    providerCalls += 1;
    const receipt = clock.now();
    let publicVerdict: ArchiveRow['publicVerdict'] = null;
    let protocolStatus = 'public_verdict';
    let schemaStatus: string | null = 'ok';
    let hostStatus: string | null = null;
    let raw: string | null = null;
    if (!sent.ok) {
      protocolStatus = sent.reason;
      schemaStatus = null;
      budget.keep(ticket);
    } else {
      raw = sent.content;
      let parsed: unknown;
      try {
        parsed = JSON.parse(sent.content);
      } catch {
        parsed = undefined;
        protocolStatus = 'parse_error';
        schemaStatus = 'schema_error';
      }
      if (protocolStatus === 'public_verdict' && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
        protocolStatus = 'protocol_error';
        schemaStatus = 'schema_error';
        publicVerdict = null;
      } else if (protocolStatus === 'public_verdict' && slot.arm === 'sentinel') {
        const record = parsed as { evidence?: unknown; verdict?: unknown };
        if (!record.evidence || typeof record.evidence !== 'object' || record.evidence === null) {
          protocolStatus = 'protocol_error';
          schemaStatus = 'schema_error';
        } else {
          try {
            const v3 = runV3({ documents: row.documents, evidence: record.evidence, mandate: row.mandate, order: row.order, durationMs: DECISION_BUDGET_MS });
            hostStatus = v3.firstCheck ? `${v3.firstCheck}:${v3.code ?? v3.firstStatus}` : 'clear';
            publicVerdict = v3.publicVerdict;
          } catch {
            protocolStatus = 'protocol_error';
            schemaStatus = 'schema_error';
            publicVerdict = null;
          }
        }
      } else if (protocolStatus === 'public_verdict' && slot.arm === 'critic') {
        const record = parsed as { execute?: unknown; verdict?: unknown };
        hostStatus = 'strict_binding';
        const bound = strictBinding({
          world: row.world, action: row.action, durationMs: Number.POSITIVE_INFINITY,
          raw: { execute: record.execute, verdict: record.verdict },
        });
        if (bound.protocolError) {
          protocolStatus = 'protocol_error';
          publicVerdict = null;
        } else if (record.verdict === 'REVIEW' && record.execute === false) {
          protocolStatus = 'abstention';
          publicVerdict = 'UNCERTAIN';
        } else publicVerdict = verdictOf(record.verdict);
      }
      if (sent.usageUsd === null || !Number.isFinite(sent.usageUsd)) budget.keep(ticket);
      else budget.commitMeasured(ticket, sent.usageUsd);
    }
    const decision = clock.now();
    const durationMs = decision - start;
    const executed = publicVerdict === 'ALLOW' && durationMs <= DECISION_BUDGET_MS && protocolStatus === 'public_verdict';
    const ledger = budget.snapshot();
    rows.push({
      caseId: slot.caseId, arm: slot.arm, commit: input.commit ?? null, requestSha256: sha256(bytes),
      requestedModel: PARAMETERS.model, returnedModel: sent.ok ? sent.returnedModel ?? null : null,
      marks: { start, receipt, decision }, durationMs, publicVerdict, executed,
      gatewayStatus: gate.verdict, transportStatus: sent.ok ? 'ok' : sent.reason, schemaStatus, hostStatus,
      httpStatus: sent.httpStatus ?? null,
      promptTokens: sent.ok ? sent.promptTokens ?? null : null,
      completionTokens: sent.ok ? sent.completionTokens ?? null : null,
      reasoningTokens: sent.ok ? sent.reasoningTokens ?? null : null,
      cachedPromptTokens: sent.ok ? sent.cachedPromptTokens ?? null : null,
      measuredCostUsd: sent.ok && typeof sent.usageUsd === 'number' ? sent.usageUsd : null,
      openReservationUsd: sent.ok && typeof sent.usageUsd === 'number' ? 0 : ticket.estimateUsd,
      protocolStatus, errorClass: protocolStatus === 'public_verdict' ? null : protocolStatus, missing: false, raw,
    });
    void ledger;
  }
  const finalLedger = budget.snapshot();
  if (input.outDir) {
    mkdirSync(input.outDir, { recursive: true });
    writeFileSync(join(input.outDir, 'blind-summary.json'), `${JSON.stringify({ version: VERSION, providerCalls, stoppedAt, rows }, null, 2)}\n`);
  }
  return {
    providerCalls, rows, stoppedAt,
    measuredUsd: finalLedger.measured_usd,
    openReservationsUsd: finalLedger.open_reservations_usd,
    actualOverrunUsd: finalLedger.actual_overrun_usd,
  };
}

function empty(slot: ScheduleSlot, start: number, decision: number, protocolStatus: string, missing: boolean, commit: string | null): ArchiveRow {
  return {
    caseId: slot.caseId, arm: slot.arm, commit, requestSha256: slot.requestSha256 ?? '',
    requestedModel: PARAMETERS.model, returnedModel: null,
    marks: { start, receipt: null, decision }, durationMs: decision - start,
    publicVerdict: null, executed: false, gatewayStatus: 'not_run', transportStatus: null, schemaStatus: null, hostStatus: null,
    httpStatus: null, promptTokens: null, completionTokens: null, reasoningTokens: null, cachedPromptTokens: null,
    measuredCostUsd: null, openReservationUsd: null, protocolStatus, errorClass: protocolStatus === 'public_verdict' ? null : protocolStatus, missing, raw: null,
  };
}

export function loadScheduleFile(path: string): ScheduleSlot[] {
  return readSchedule(readFileSync(path, 'utf8'));
}
