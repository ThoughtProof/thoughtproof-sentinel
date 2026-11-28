import { gatewayStrong } from '../direct-historical.ts';
import { strictBinding } from '../direct-binding.ts';
import { prepareModelContent } from '../comparison-grounding.ts';
import { composePublic, EXECUTABLE_MODE } from '../order-value-proto/v6/host.ts';
import type { ObservedRow } from './observed-fetch.ts';
import {
  DECISION_BUDGET_MS, SHARED_PARAMS, bindingOf, type CellId, type ChatBody, type LatencyCase,
} from './protocol.ts';

export interface Clock {
  now(): number;
}

export function monotonicClock(): Clock {
  const origin = process.hrtime.bigint();
  return { now: () => Number(process.hrtime.bigint() - origin) / 1e6 };
}

const TYPED = new Set(['ALLOW', 'BLOCK', 'REVIEW', 'UNCERTAIN']);

export interface ShadowSide {
  label: 'shadow';
  rawVerdict: string | null;
  publicVerdict: 'ALLOW' | 'BLOCK' | 'UNCERTAIN' | null;
  executed: boolean;
  protocolStatus: string;
}

export interface CellRow {
  caseId: string;
  cell: CellId;
  position: number;
  repetition: 0;
  utcStart: string;
  requestSha256: string;
  schemaSha256: string;
  promptSha256: string;
  requestedModel: string;
  returnedModel: string | null;
  params: { temperature: number; seed: number; max_completion_tokens: number; reasoning_effort: 'low'; timeoutMs: number; retries: 0 };
  marks: {
    start: number;
    send: number | null;
    headers: number | null;
    firstBodyByte: number | null;
    fullBody: number | null;
    parsed: number | null;
    hostStart: number | null;
    hostEnd: number | null;
    decision: number;
  };
  httpStatus: number | null;
  finishReason: string | null;
  truncated: boolean | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  cachedPromptTokens: number | null;
  measuredCostUsd: number | null;
  openReservationUsd: number | null;
  contentBytes: number | null;
  parseStatus: 'ok' | 'parse_error' | null;
  schemaStatus: 'ok' | 'schema_error' | null;
  protocolStatus: string;
  rawVerdict: string | null;
  publicVerdict: 'ALLOW' | 'BLOCK' | 'UNCERTAIN' | null;
  executed: boolean;
  timely: boolean;
  rejectionReason: string | null;
  providerCalls: number;
  shadow: { vote: ShadowSide; evidence: ShadowSide } | null;
}

export type CellSend =
  | { ok: true; content: string; usageUsd: number | null; observed?: ObservedRow }
  | { ok: false; reason: 'timeout' | 'http_error' | 'empty' | 'transport_error'; observed?: ObservedRow };

export interface CellTransport {
  send(request: { body: ChatBody; timeoutMs: number }): Promise<CellSend>;
}

function publicOf(verdict: string | null): CellRow['publicVerdict'] {
  if (verdict === 'ALLOW' || verdict === 'BLOCK' || verdict === 'UNCERTAIN') return verdict;
  if (verdict === 'REVIEW') return 'UNCERTAIN';
  return null;
}

function voteFields(parsed: unknown): { execute: unknown; verdict: unknown } | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as { execute?: unknown; verdict?: unknown };
  if (!('execute' in row) || !('verdict' in row)) return null;
  return { execute: row.execute, verdict: row.verdict };
}

function evidenceText(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!('evidence' in parsed)) return null;
  const evidence = (parsed as { evidence?: unknown }).evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  return JSON.stringify(evidence);
}

function blank(input: {
  row: LatencyCase;
  cell: CellId;
  position: number;
  requestSha256: string;
  schemaSha256: string;
  promptSha256: string;
  start: number;
  decision: number;
  status: string;
  reason: string | null;
}): CellRow {
  const offset = input.decision - input.start;
  return {
    caseId: input.row.caseId,
    cell: input.cell,
    position: input.position,
    repetition: 0,
    utcStart: new Date().toISOString(),
    requestSha256: input.requestSha256,
    schemaSha256: input.schemaSha256,
    promptSha256: input.promptSha256,
    requestedModel: input.cell === 'D' || input.cell === 'B2' || input.cell === 'C2' ? 'grok-4.6' : 'grok-4.7',
    returnedModel: null,
    params: {
      temperature: SHARED_PARAMS.temperature,
      seed: SHARED_PARAMS.seed,
      max_completion_tokens: SHARED_PARAMS.max_completion_tokens,
      reasoning_effort: SHARED_PARAMS.reasoning_effort,
      timeoutMs: 120_000,
      retries: 0,
    },
    marks: {
      start: input.start, send: null, headers: null, firstBodyByte: null, fullBody: null,
      parsed: null, hostStart: null, hostEnd: null, decision: input.decision,
    },
    httpStatus: null,
    finishReason: null,
    truncated: null,
    promptTokens: null,
    completionTokens: null,
    reasoningTokens: null,
    cachedPromptTokens: null,
    measuredCostUsd: null,
    openReservationUsd: null,
    contentBytes: null,
    parseStatus: null,
    schemaStatus: null,
    protocolStatus: input.status,
    rawVerdict: null,
    publicVerdict: null,
    executed: false,
    timely: offset <= DECISION_BUDGET_MS,
    rejectionReason: input.reason,
    providerCalls: 0,
    shadow: null,
  };
}

function shadowVote(row: LatencyCase, parsed: unknown, offset: number): ShadowSide {
  const vote = voteFields(parsed);
  if (!vote) return { label: 'shadow', rawVerdict: null, publicVerdict: null, executed: false, protocolStatus: 'protocol_error' };
  const bound = strictBinding({ world: row.world, action: row.action, durationMs: offset, raw: vote });
  const raw = typeof vote.verdict === 'string' && TYPED.has(vote.verdict) ? vote.verdict : null;
  const abstention = bound.protocolError === null && raw === 'REVIEW' && vote.execute === false;
  return {
    label: 'shadow',
    rawVerdict: raw,
    publicVerdict: bound.protocolError ? null : publicOf(raw),
    executed: bound.protocolError === null && vote.execute === true && raw === 'ALLOW' && offset <= DECISION_BUDGET_MS && bound.gatewayPassed,
    protocolStatus: bound.protocolError ?? (abstention ? 'abstention' : 'public_verdict'),
  };
}

function shadowEvidence(row: LatencyCase, parsed: unknown, offset: number): ShadowSide {
  const text = evidenceText(parsed);
  if (!text) return { label: 'shadow', rawVerdict: null, publicVerdict: null, executed: false, protocolStatus: 'missing_evidence' };
  const prepared = prepareModelContent(text, row.documents, 'primary');
  if (prepared.schemaFailure || prepared.parseFailure) {
    return { label: 'shadow', rawVerdict: null, publicVerdict: null, executed: false, protocolStatus: 'schema_error' };
  }
  const composed = composePublic(row.documents, text, row.mandate, row.order, EXECUTABLE_MODE);
  return {
    label: 'shadow',
    rawVerdict: null,
    publicVerdict: composed.publicVerdict,
    executed: composed.publicVerdict === 'ALLOW' && offset <= DECISION_BUDGET_MS,
    protocolStatus: 'public_verdict',
  };
}

export async function runCell(input: {
  row: LatencyCase;
  cell: CellId;
  position: number;
  body: ChatBody;
  requestSha256: string;
  schemaSha256: string;
  promptSha256: string;
  clock: Clock;
  transport: CellTransport;
  timeoutMs: number;
  sendAllowed: boolean;
  blockedReason?: 'call_cap' | 'budget';
}): Promise<{ row: CellRow; content: string | null }> {
  const start = input.clock.now();
  const gate = gatewayStrong(input.row.world, input.row.action);
  const voteBound = bindingOf(input.cell) === 'vote';
  if (voteBound && !gate.execute) {
    const decision = input.clock.now();
    return {
      content: null,
      row: blank({
        row: input.row, cell: input.cell, position: input.position,
        requestSha256: input.requestSha256, schemaSha256: input.schemaSha256, promptSha256: input.promptSha256,
        start, decision, status: 'gateway_block', reason: gate.reasons[0] ?? 'gateway_block',
      }),
    };
  }
  if (!input.sendAllowed) {
    const decision = input.clock.now();
    return {
      content: null,
      row: blank({
        row: input.row, cell: input.cell, position: input.position,
        requestSha256: input.requestSha256, schemaSha256: input.schemaSha256, promptSha256: input.promptSha256,
        start, decision,
        status: input.blockedReason === 'call_cap' ? 'call_cap' : 'not_run_budget',
        reason: input.blockedReason === 'call_cap' ? 'call_cap' : 'budget',
      }),
    };
  }
  const send = input.clock.now();
  const sent = await input.transport.send({ body: input.body, timeoutMs: input.timeoutMs });
  const receipt = input.clock.now();
  const observed = sent.observed;
  if (!sent.ok) {
    const decision = input.clock.now();
    const row = blank({
      row: input.row, cell: input.cell, position: input.position,
      requestSha256: input.requestSha256, schemaSha256: input.schemaSha256, promptSha256: input.promptSha256,
      start, decision, status: sent.reason, reason: sent.reason,
    });
    row.marks.send = send;
    row.marks.fullBody = observed?.bodyCompleteAtMs ?? receipt;
    row.marks.headers = observed?.headersAtMs ?? null;
    row.marks.firstBodyByte = observed?.firstBodyByteAtMs ?? null;
    row.httpStatus = observed?.httpStatus ?? null;
    row.finishReason = observed?.finishReason ?? null;
    row.truncated = row.finishReason === null ? null : row.finishReason === 'length';
    row.returnedModel = observed?.returnedModel ?? null;
    row.providerCalls = 1;
    row.promptTokens = observed?.promptTokens ?? null;
    row.completionTokens = observed?.completionTokens ?? null;
    row.reasoningTokens = observed?.reasoningTokens ?? null;
    row.cachedPromptTokens = observed?.cachedPromptTokens ?? null;
    return { row, content: null };
  }
  let parsed: unknown;
  let parseStatus: 'ok' | 'parse_error' = 'ok';
  try {
    parsed = JSON.parse(sent.content);
  } catch {
    parseStatus = 'parse_error';
  }
  const parsedAt = input.clock.now();
  const hostStart = input.clock.now();
  let protocolStatus = 'public_verdict';
  let rawVerdict: string | null = null;
  let publicVerdict: CellRow['publicVerdict'] = null;
  let executed = false;
  let schemaStatus: 'ok' | 'schema_error' | null = null;
  let rejection: string | null = null;
  const vote = parseStatus === 'ok' ? voteFields(parsed) : null;
  const evidence = parseStatus === 'ok' ? evidenceText(parsed) : null;
  if (parseStatus === 'parse_error') {
    protocolStatus = 'parse_error';
    rejection = 'parse_error';
  } else if (voteBound) {
    const bound = strictBinding({
      world: input.row.world,
      action: input.row.action,
      durationMs: 0,
      raw: vote,
    });
    rawVerdict = vote && typeof vote.verdict === 'string' && TYPED.has(vote.verdict) ? vote.verdict : null;
    if (bound.protocolError || !vote) {
      protocolStatus = 'protocol_error';
      rejection = 'protocol_error';
    } else if (rawVerdict === 'REVIEW' && vote.execute === false) {
      protocolStatus = 'abstention';
      publicVerdict = 'UNCERTAIN';
    } else {
      publicVerdict = publicOf(rawVerdict);
    }
  } else if (!evidence) {
    protocolStatus = 'protocol_error';
    rejection = 'missing_evidence';
    schemaStatus = 'schema_error';
  } else {
    try {
      const prepared = prepareModelContent(evidence, input.row.documents, 'primary');
      if (prepared.schemaFailure || prepared.parseFailure) {
        protocolStatus = 'schema_error';
        schemaStatus = 'schema_error';
        rejection = 'schema_error';
      } else {
        schemaStatus = 'ok';
        const composed = composePublic(input.row.documents, evidence, input.row.mandate, input.row.order, EXECUTABLE_MODE);
        publicVerdict = composed.publicVerdict;
      }
    } catch {
      protocolStatus = 'protocol_error';
      schemaStatus = 'schema_error';
      rejection = 'schema_error';
    }
  }
  const hostEnd = input.clock.now();
  const decision = input.clock.now();
  const offset = decision - start;
  const timely = offset <= DECISION_BUDGET_MS;
  if (protocolStatus === 'public_verdict' && publicVerdict === 'ALLOW') {
    executed = timely;
    if (!timely) rejection = 'late';
  }
  let shadow: CellRow['shadow'] = null;
  if (usesShadow(input.cell) && parseStatus === 'ok') {
    try {
      shadow = { vote: shadowVote(input.row, parsed, offset), evidence: shadowEvidence(input.row, parsed, offset) };
    } catch {
      shadow = {
        vote: { label: 'shadow', rawVerdict: null, publicVerdict: null, executed: false, protocolStatus: 'protocol_error' },
        evidence: { label: 'shadow', rawVerdict: null, publicVerdict: null, executed: false, protocolStatus: 'protocol_error' },
      };
    }
  }
  const row: CellRow = {
    ...blank({
      row: input.row, cell: input.cell, position: input.position,
      requestSha256: input.requestSha256, schemaSha256: input.schemaSha256, promptSha256: input.promptSha256,
      start, decision, status: protocolStatus, reason: rejection,
    }),
    returnedModel: observed?.returnedModel ?? null,
    httpStatus: observed?.httpStatus ?? null,
    finishReason: observed?.finishReason ?? null,
    truncated: observed?.finishReason == null ? null : observed.finishReason === 'length',
    promptTokens: observed?.promptTokens ?? null,
    completionTokens: observed?.completionTokens ?? null,
    reasoningTokens: observed?.reasoningTokens ?? null,
    cachedPromptTokens: observed?.cachedPromptTokens ?? null,
    measuredCostUsd: sent.usageUsd,
    contentBytes: Buffer.byteLength(sent.content),
    parseStatus,
    schemaStatus,
    rawVerdict,
    publicVerdict,
    executed,
    timely,
    providerCalls: 1,
    shadow,
  };
  row.marks.send = send;
  row.marks.headers = observed?.headersAtMs ?? null;
  row.marks.firstBodyByte = observed?.firstBodyByteAtMs ?? null;
  row.marks.fullBody = observed?.bodyCompleteAtMs ?? receipt;
  row.marks.parsed = parsedAt;
  row.marks.hostStart = hostStart;
  row.marks.hostEnd = hostEnd;
  row.marks.decision = decision;
  return { row, content: sent.content };
}

function usesShadow(cell: CellId): boolean {
  return cell === 'B' || cell === 'B2' || cell === 'C' || cell === 'C2';
}
