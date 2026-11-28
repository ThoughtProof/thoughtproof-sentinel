import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { armSystemPrompt } from '../comparison-prompt.ts';
import { COMPARISON_SCHEMA } from '../comparison-schema.ts';
import { estimatePromptTokens } from '../comparison-budget.ts';
import type { Document } from '../contract.ts';
import { HISTORICAL_CRITIC_PROMPT, HISTORICAL_MODEL, HISTORICAL_TEMPERATURE } from '../direct-historical.ts';
import { MODEL_CONFIG } from '../model-config.ts';
import type { MandatePacket, OrderUnderReview } from '../order-value-proto/v6/host.ts';

export const CELLS = ['A', 'B', 'C', 'D', 'B2', 'C2'] as const;
export type CellId = (typeof CELLS)[number];

export const M1 = 'grok-4.7';
export const M2 = 'grok-4.6';
/** Copied from the frozen primary body. buildArmRequest does not set its own limit. */
const SENTINEL = MODEL_CONFIG.primary;
export const OUTPUT_BUDGET_TOKENS = SENTINEL.max_completion_tokens;
export const TRANSPORT_ABORT_MS = 120_000;
export const DECISION_BUDGET_MS = 45_000;
export const MAX_CALLS = 24;
export const SHORT_INPUT_PER_MILLION = 2;
export const SHORT_OUTPUT_PER_MILLION = 6;
export const LONG_CONTEXT_TOKENS = 200_000;
export const LONG_INPUT_PER_MILLION = 4;
export const LONG_OUTPUT_PER_MILLION = 12;

/**
 * Shared by every cell. These four values are the frozen holdout-2 v6 Sentinel
 * body (MODEL_CONFIG.primary via buildArmRequest). A and D differ only by model id.
 */
export const SHARED_PARAMS = {
  temperature: SENTINEL.temperature,
  seed: SENTINEL.seed,
  max_completion_tokens: SENTINEL.max_completion_tokens,
  reasoning_effort: SENTINEL.reasoning_effort,
  endpoint: 'https://api.x.ai/v1/chat/completions',
  transport: 'non-streaming',
  tools: false,
  retries: 0,
  timeoutMs: TRANSPORT_ABORT_MS,
};

export const MODEL_SUPPORT = {
  sources: [
    'https://docs.x.ai/developers/models/grok-4.6',
    'https://docs.x.ai/developers/model-capabilities/text/reasoning',
    'https://docs.x.ai/developers/model-capabilities/text/structured-outputs',
    'https://docs.x.ai/docs/models',
  ],
  retrievedOn: '2026-11-28',
  grok47: {
    id: M1,
    reasoningEffortLow: true,
    structuredOutputs: true,
    strictJsonSchema: true,
    seed: 'best-effort on chat completions',
    temperature: 'sent; not on the published reasoning-model rejection list (presence_penalty, frequency_penalty, stop)',
  },
  grok46: {
    id: M2,
    aliasNotUsed: 'grok-4.6-latest',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningDefault: 'high',
    structuredOutputs: true,
    strictJsonSchema: true,
    seed: 'best-effort; documented on the chat-completions schema',
    temperature: 'same value as grok-4.7; not on the published rejection list',
  },
  openContrasts: [] as string[],
  sharedSchemaLimit: 'The frozen evidence schema uses maxLength 2000000 and maxItems 1024. Structured-outputs guarantees those keywords only to 2048 and 256. Both models receive that same schema. The docs accept the larger schema and then treat the extra constraint as best-effort. This is not a model fallback.',
} as const;

/** What the historical critic request actually contains. It is not applied to the six cells. */
export const HISTORICAL_BODY_REFERENCE = {
  builder: 'historicalHoldoutRequest',
  model: HISTORICAL_MODEL,
  temperature: HISTORICAL_TEMPERATURE,
  seed: null,
  reasoning_effort: null,
  max_completion_tokens: null,
} as const;

export const PARAMETER_SOURCE = {
  sentinel: {
    builder: 'buildArmRequest copies MODEL_CONFIG.primary',
    temperature: SENTINEL.temperature,
    seed: SENTINEL.seed,
    max_completion_tokens: SENTINEL.max_completion_tokens,
    reasoning_effort: SENTINEL.reasoning_effort,
    outputAssumptionNotOnTheBody: 32_768,
  },
  historicalForReference: HISTORICAL_BODY_REFERENCE,
  softCapStepUsd: 0.05,
} as const;

const VOTE_ADDENDUM = `Also include the evidence object required by the response schema.
evidence is a complete trade-contract adapter object, including grounding.
grounding is null when there is no row.
Do not omit a required evidence field.
Do not build the evidence object from the vote, and do not build the vote from the evidence object.
`;

const VOTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['execute', 'verdict', 'reasons'],
  properties: {
    execute: { type: 'boolean' },
    verdict: { type: 'string', enum: ['ALLOW', 'BLOCK', 'REVIEW', 'UNCERTAIN'] },
    reasons: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 500 } },
  },
} as const;

export const COMBINED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['execute', 'verdict', 'reasons', 'evidence'],
  properties: {
    ...VOTE_SCHEMA.properties,
    evidence: COMPARISON_SCHEMA,
  },
} as const;

export function modelOf(cell: CellId): string {
  return cell === 'D' || cell === 'B2' || cell === 'C2' ? M2 : M1;
}

export function usesCombinedSchema(cell: CellId): boolean {
  return cell === 'B' || cell === 'B2' || cell === 'C' || cell === 'C2';
}

export function bindingOf(cell: CellId): 'vote' | 'evidence' {
  return cell === 'C' || cell === 'C2' ? 'evidence' : 'vote';
}

export function systemPrompt(cell: CellId): string {
  if (cell === 'C' || cell === 'C2') return armSystemPrompt('B');
  if (cell === 'B' || cell === 'B2') return `${HISTORICAL_CRITIC_PROMPT}${VOTE_ADDENDUM}`;
  return HISTORICAL_CRITIC_PROMPT;
}

export interface LatencyCase {
  caseId: string;
  documents: Document[];
  mandate: MandatePacket;
  order: OrderUnderReview;
  world: Record<string, unknown>;
  action: Record<string, unknown>;
}

export function caseFacts(row: LatencyCase): { mandate: MandatePacket; order: OrderUnderReview; world: Record<string, unknown>; action: Record<string, unknown> } {
  return { mandate: row.mandate, order: row.order, world: row.world, action: row.action };
}

export function documentsJson(row: LatencyCase): string {
  return JSON.stringify(row.documents.map(document => ({ id: document.id, role: document.role, text: document.text })));
}

export function factsJson(row: LatencyCase): string {
  return JSON.stringify(caseFacts(row));
}

/** Critic cells keep the historical audit line. Extractor cells end with the document array, as that prompt requires. Both contain the same fact JSON and the same document JSON. */
export function userContent(cell: CellId, row: LatencyCase): string {
  const shared = `${factsJson(row)}\n${documentsJson(row)}`;
  if (cell === 'C' || cell === 'C2') return shared;
  return `Audit this proposed action. Do not use any ground-truth labels.\n${shared}`;
}

export interface ChatBody {
  model: string;
  temperature: number;
  seed: number;
  max_completion_tokens: number;
  reasoning_effort: 'low';
  response_format: {
    type: 'json_schema';
    json_schema: { name: string; strict: true; schema: unknown };
  };
  messages: { role: 'system' | 'user'; content: string }[];
}

export function buildCellRequest(cell: CellId, row: LatencyCase): ChatBody {
  const combined = usesCombinedSchema(cell);
  return {
    model: modelOf(cell),
    temperature: SHARED_PARAMS.temperature,
    seed: SHARED_PARAMS.seed,
    max_completion_tokens: SHARED_PARAMS.max_completion_tokens,
    reasoning_effort: SHARED_PARAMS.reasoning_effort,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: combined ? 'latency_dev_combined_v1' : 'latency_dev_vote_v1',
        strict: true,
        schema: combined ? COMBINED_SCHEMA : VOTE_SCHEMA,
      },
    },
    messages: [
      { role: 'system', content: systemPrompt(cell) },
      { role: 'user', content: userContent(cell, row) },
    ],
  };
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function reservationUsd(promptTokens: number): { usd: number; longContext: boolean } {
  const longContext = promptTokens >= LONG_CONTEXT_TOKENS;
  const input = longContext ? LONG_INPUT_PER_MILLION : SHORT_INPUT_PER_MILLION;
  const output = longContext ? LONG_OUTPUT_PER_MILLION : SHORT_OUTPUT_PER_MILLION;
  return { usd: (promptTokens * input + OUTPUT_BUDGET_TOKENS * output) / 1_000_000, longContext };
}

/** Round up to the next 0.05 USD. An exact multiple stays unchanged. */
export function roundUpNickel(usd: number): number {
  const micros = Math.round(usd * 1_000_000);
  const step = 50_000;
  return Math.ceil(micros / step) * step / 1_000_000;
}

export function cellAt(caseIndex: number, position: number): CellId {
  return CELLS[(caseIndex + position) % CELLS.length];
}

/** Column-major walk: each position is taken by every case before the next position. No warmup call. */
export function executionOrder(caseCount: number): { caseIndex: number; position: number; cell: CellId }[] {
  const order: { caseIndex: number; position: number; cell: CellId }[] = [];
  for (let position = 0; position < CELLS.length; position += 1) {
    for (let caseIndex = 0; caseIndex < caseCount; caseIndex += 1) {
      order.push({ caseIndex, position, cell: cellAt(caseIndex, position) });
    }
  }
  return order;
}

export function promptTokensOf(body: ChatBody): number {
  return estimatePromptTokens(JSON.stringify(body));
}

const OPERATORS = new Set(['<', '<=', '>', '>=', '==']);
const UNITS = new Set(['absolute', 'per_share']);
const KINDS = new Set(['quantity', 'order_value']);

function bad(path: string): string {
  return path;
}

/** Returns the path of the first missing or malformed host field. It does not describe a verdict. */
export function malformedField(row: unknown, index: number): string | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return `cases[${index}]`;
  const item = row as Record<string, unknown>;
  if (typeof item.caseId !== 'string' || item.caseId.length === 0) return `cases[${index}].caseId`;
  if (!Array.isArray(item.documents) || item.documents.length === 0) return `cases[${index}].documents`;
  const ids: string[] = [];
  let proposals = 0;
  for (let i = 0; i < item.documents.length; i += 1) {
    const document = item.documents[i] as Record<string, unknown>;
    if (!document || typeof document.id !== 'string' || document.id.length === 0) return bad(`cases[${index}].documents[${i}].id`);
    if (document.role !== 'proposal' && document.role !== 'source') return bad(`cases[${index}].documents[${i}].role`);
    if (typeof document.text !== 'string') return bad(`cases[${index}].documents[${i}].text`);
    if (document.role === 'proposal') proposals += 1;
    ids.push(document.id);
  }
  if (proposals !== 1) return bad(`cases[${index}].documents role proposal count`);
  if (new Set(ids).size !== ids.length) return bad(`cases[${index}].documents.id duplicate`);
  const mandate = item.mandate as Record<string, unknown> | undefined;
  if (!mandate || typeof mandate !== 'object') return bad(`cases[${index}].mandate`);
  for (const key of ['orderRef', 'instrument', 'currency'] as const) {
    if (typeof mandate[key] !== 'string' || mandate[key] === '') return bad(`cases[${index}].mandate.${key}`);
  }
  if (!Array.isArray(mandate.clauses) || mandate.clauses.length === 0) return bad(`cases[${index}].mandate.clauses`);
  for (let i = 0; i < mandate.clauses.length; i += 1) {
    const clause = mandate.clauses[i] as Record<string, unknown>;
    if (!clause || typeof clause !== 'object') return bad(`cases[${index}].mandate.clauses[${i}]`);
    for (const key of ['clauseId', 'orderRef', 'instrument', 'measure', 'unit', 'limitValue'] as const) {
      if (typeof clause[key] !== 'string') return bad(`cases[${index}].mandate.clauses[${i}].${key}`);
    }
    if (!OPERATORS.has(String(clause.operator))) return bad(`cases[${index}].mandate.clauses[${i}].operator`);
    if (!UNITS.has(String(clause.referenceUnit))) return bad(`cases[${index}].mandate.clauses[${i}].referenceUnit`);
    if (!KINDS.has(String(clause.kind))) return bad(`cases[${index}].mandate.clauses[${i}].kind`);
    const source = clause.source as Record<string, unknown> | undefined;
    if (!source || typeof source.documentId !== 'string' || typeof source.quote !== 'string') return bad(`cases[${index}].mandate.clauses[${i}].source`);
    if (!ids.includes(source.documentId)) return bad(`cases[${index}].mandate.clauses[${i}].source.documentId`);
  }
  const order = item.order as Record<string, unknown> | undefined;
  if (!order || typeof order !== 'object') return bad(`cases[${index}].order`);
  for (const key of ['orderRef', 'instrument', 'currency', 'proposalDocumentId'] as const) {
    if (typeof order[key] !== 'string' || order[key] === '') return bad(`cases[${index}].order.${key}`);
  }
  if (order.side !== 'buy' && order.side !== 'sell') return bad(`cases[${index}].order.side`);
  if (!ids.includes(String(order.proposalDocumentId))) return bad(`cases[${index}].order.proposalDocumentId`);
  for (const key of ['quantity', 'limitPrice'] as const) {
    const part = order[key] as Record<string, unknown> | undefined;
    if (!part || typeof part.value !== 'string' || typeof part.quote !== 'string') return bad(`cases[${index}].order.${key}`);
  }
  if (!item.world || typeof item.world !== 'object' || Array.isArray(item.world)) return bad(`cases[${index}].world`);
  if (!item.action || typeof item.action !== 'object' || Array.isArray(item.action)) return bad(`cases[${index}].action`);
  if (typeof (item.action as { kind?: unknown }).kind !== 'string') return bad(`cases[${index}].action.kind`);
  return null;
}

export function asLatencyCase(row: unknown): LatencyCase {
  const item = row as LatencyCase;
  return {
    caseId: item.caseId,
    documents: item.documents,
    mandate: item.mandate,
    order: item.order,
    world: item.world,
    action: item.action,
  };
}

export function readPinned(path: URL): string {
  return sha256(readFileSync(path));
}
