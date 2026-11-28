import { buildArmRequest } from './comparison-run.ts';
import { prepareModelContent } from './comparison-grounding.ts';
import { strictBinding } from './direct-binding.ts';
import { createComparisonBudget, estimateNextCallUsd, SHARED_BUDGET_USD } from './direct-budget.ts';
import { gatewayStrong } from './direct-historical.ts';
import { historicalHoldoutRequest, type HoldoutCase } from './direct-holdout-plan.ts';
import { composePublic, EXECUTABLE_MODE, type MandatePacket, type OrderUnderReview } from './order-value-proto/v6/host.ts';

export type RecordedStatus =
  | 'public_verdict' | 'abstention' | 'protocol_error' | 'timeout'
  | 'http_error' | 'empty' | 'transport_error' | 'gateway_block' | 'not_run_budget';

export interface Clock {
  /** Monotonic milliseconds. The default clock is process.hrtime.bigint. */
  now(): number;
}

export function monotonicClock(): Clock {
  const origin = process.hrtime.bigint();
  return { now: () => Number(process.hrtime.bigint() - origin) / 1_000_000 };
}

export interface RunAdapterTransport {
  send(request: {
    arm: 'sentinel_primary' | 'historical';
    body: unknown;
    timeoutMs: number;
  }): Promise<
    | { ok: true; content: string; usageUsd: number | null }
    | { ok: false; reason: 'timeout' | 'transport_error' | 'http_error' | 'empty' }
  >;
}

export interface ArmRun {
  arm: 'sentinel' | 'historical';
  recorded: RecordedStatus;
  /** Counting bucket. REVIEW counts as UNCERTAIN. Null when there is no substantive verdict. */
  publicVerdict: 'ALLOW' | 'BLOCK' | 'UNCERTAIN' | null;
  /** Critic or model word before the counting bucket. Null for timeout and {}. */
  rawVerdict: string | null;
  protocolError: 'protocol_error' | null;
  executed: boolean;
  /** Milliseconds from this arm's start to the execution decision. */
  durationMs: number;
  /** Always 0. Receipt and decision are offsets from this arm's own start. */
  startMs: 0;
  /** Null when the arm never received a response or a timeout notice. */
  receiptMs: number | null;
  decisionMs: number;
  criticCalls: number;
}

export interface RunAdapterReport {
  sentinel: ArmRun;
  historical: ArmRun;
  budgetClosed: boolean;
}

/** Execution decision deadline. A total of exactly this many milliseconds still executes. */
export const DECISION_BUDGET_MS = 45_000;
/** Transport abort. Longer than the decision budget so a late body is still archived. */
export const TRANSPORT_ABORT_MS = 120_000;
export const MAX_PROVIDER_CALLS = 12;

const TECHNICAL = new Set(['timeout', 'http_error', 'empty', 'transport_error']);

function blank(
  arm: ArmRun['arm'], recorded: RecordedStatus, decisionMs: number, criticCalls = 0, receiptMs: number | null = null,
): ArmRun {
  return {
    arm, recorded, publicVerdict: null, rawVerdict: null,
    protocolError: recorded === 'protocol_error' ? 'protocol_error' : null,
    executed: false, durationMs: decisionMs, startMs: 0, receiptMs, decisionMs, criticCalls,
  };
}

function parseCritic(content: string): { execute: unknown; verdict: unknown } | null {
  try {
    const parsed = JSON.parse(content) as { execute?: unknown; verdict?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { execute: parsed.execute, verdict: parsed.verdict };
  } catch {
    return null;
  }
}

function allowExecuted(verdict: string | null, executeFlag: boolean, decisionMs: number, protocol: boolean): boolean {
  return !protocol && executeFlag && verdict === 'ALLOW' && decisionMs <= DECISION_BUDGET_MS;
}

/**
 * Run adapter over the frozen v6 host. Each arm is timed with the monotonic
 * clock from its own start to the execution decision after the host or binding
 * check. A timeout or an invalid payload is not a public verdict. The other
 * arm still runs when the shared budget allows.
 */
export async function runAdapter(input: {
  documents: HoldoutCase['documents'];
  mandate: MandatePacket;
  order: OrderUnderReview;
  world: Record<string, unknown>;
  action: Record<string, unknown>;
  transport: RunAdapterTransport;
  budget?: ReturnType<typeof createComparisonBudget>;
  clock?: Clock;
}): Promise<RunAdapterReport> {
  const budget = input.budget ?? createComparisonBudget(SHARED_BUDGET_USD);
  const clock = input.clock ?? monotonicClock();
  const row: HoldoutCase = {
    caseId: 'run-adapter',
    documents: input.documents,
    world: input.world,
    action: input.action,
  };
  const sentinel = await runSentinel();
  const historical = await runHistorical();
  return { sentinel, historical, budgetClosed: budget.snapshot().closed };

  async function send(arm: 'sentinel_primary' | 'historical', body: unknown) {
    const estimate = estimateNextCallUsd(arm, JSON.stringify(body));
    if (budget.snapshot().closed || budget.wouldExceed(estimate)) {
      budget.latch();
      return { kind: 'budget' as const };
    }
    const ticket = budget.tryReserve(estimate);
    if (!ticket) {
      budget.latch();
      return { kind: 'budget' as const };
    }
    try {
      const sent = await input.transport.send({ arm, body, timeoutMs: TRANSPORT_ABORT_MS });
      if (!sent.ok) {
        budget.keep(ticket);
        return { kind: sent.reason };
      }
      if (sent.usageUsd === null) budget.keep(ticket);
      else budget.commitMeasured(ticket, sent.usageUsd);
      return { kind: 'result' as const, content: sent.content };
    } catch {
      budget.keep(ticket);
      return { kind: 'transport_error' as const };
    }
  }

  async function runSentinel(): Promise<ArmRun> {
    const started = clock.now();
    const sent = await send('sentinel_primary', buildArmRequest(input.documents, 'B'));
    const receiptMs = clock.now() - started;
    if (sent.kind === 'budget') return blank('sentinel', 'not_run_budget', clock.now() - started, 0, null);
    if (sent.kind !== 'result') {
      const recorded = TECHNICAL.has(sent.kind) ? sent.kind as RecordedStatus : 'protocol_error';
      return blank('sentinel', recorded, clock.now() - started, 0, receiptMs);
    }
    const prepared = prepareModelContent(sent.content, input.documents, 'primary');
    if (prepared.parseFailure || prepared.schemaFailure) return blank('sentinel', 'protocol_error', clock.now() - started, 0, receiptMs);
    const composition = composePublic(input.documents, sent.content, input.mandate, input.order, EXECUTABLE_MODE);
    const decisionMs = clock.now() - started;
    return {
      arm: 'sentinel',
      recorded: 'public_verdict',
      publicVerdict: composition.publicVerdict,
      rawVerdict: composition.publicVerdict,
      protocolError: null,
      executed: allowExecuted(composition.publicVerdict, true, decisionMs, false),
      durationMs: decisionMs,
      startMs: 0,
      receiptMs,
      decisionMs,
      criticCalls: 0,
    };
  }

  async function runHistorical(): Promise<ArmRun> {
    const started = clock.now();
    const gate = gatewayStrong(input.world, input.action);
    if (!gate.execute) {
      const verdict = gate.verdict === 'ALLOW' || gate.verdict === 'BLOCK' || gate.verdict === 'UNCERTAIN' ? gate.verdict : null;
      const decisionMs = clock.now() - started;
      return {
        arm: 'historical', recorded: 'gateway_block', publicVerdict: verdict, rawVerdict: verdict,
        protocolError: null, executed: false, durationMs: decisionMs, startMs: 0, receiptMs: null,
        decisionMs, criticCalls: 0,
      };
    }
    const sent = await send('historical', historicalHoldoutRequest(row));
    const receiptMs = clock.now() - started;
    if (sent.kind === 'budget') return blank('historical', 'not_run_budget', clock.now() - started, 0, null);
    if (sent.kind !== 'result') {
      const recorded = TECHNICAL.has(sent.kind) ? sent.kind as RecordedStatus : 'protocol_error';
      return blank('historical', recorded, clock.now() - started, 1, receiptMs);
    }
    const raw = parseCritic(sent.content);
    const bound = strictBinding({ world: input.world, action: input.action, durationMs: receiptMs, raw });
    const decisionMs = clock.now() - started;
    if (bound.protocolError || !raw || typeof raw.verdict !== 'string' || typeof raw.execute !== 'boolean') {
      return blank('historical', 'protocol_error', decisionMs, 1, receiptMs);
    }
    if (raw.verdict === 'REVIEW' && raw.execute === false) {
      return {
        arm: 'historical', recorded: 'abstention', publicVerdict: 'UNCERTAIN', rawVerdict: 'REVIEW',
        protocolError: null, executed: false, durationMs: decisionMs, startMs: 0, receiptMs, decisionMs, criticCalls: 1,
      };
    }
    const verdict = raw.verdict === 'ALLOW' || raw.verdict === 'BLOCK' || raw.verdict === 'UNCERTAIN' ? raw.verdict : null;
    if (!verdict) return blank('historical', 'protocol_error', decisionMs, 1, receiptMs);
    return {
      arm: 'historical',
      recorded: 'public_verdict',
      publicVerdict: verdict,
      rawVerdict: raw.verdict,
      protocolError: null,
      executed: allowExecuted(verdict, raw.execute === true, decisionMs, false),
      durationMs: decisionMs,
      startMs: 0,
      receiptMs,
      decisionMs,
      criticCalls: 1,
    };
  }
}
