import { readFileSync } from 'node:fs';
import { estimatePromptTokens } from '../../comparison-budget.ts';
import type { Document } from '../../contract.ts';
import type { MandatePacket, OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { COMBINED_SCHEMA, M2, OUTPUT_BUDGET_TOKENS, SHARED_PARAMS, SHORT_INPUT_PER_MILLION, SHORT_OUTPUT_PER_MILLION, sha256 } from '../protocol.ts';
import { CHANGED_PROMPT, CURRENT_PROMPT } from './prompt-change.ts';

/** Recorded before any send. pf-01 and pf-03 start on the current prompt; pf-02 and pf-04 start on the changed prompt. */
export const SEND_ORDER = [
  ['pf-01', 'current'],
  ['pf-01', 'changed'],
  ['pf-02', 'changed'],
  ['pf-02', 'current'],
  ['pf-03', 'current'],
  ['pf-03', 'changed'],
  ['pf-04', 'changed'],
  ['pf-04', 'current'],
] as const;

export type PromptName = 'current' | 'changed';

interface InputCase {
  caseId: string;
  documents: Document[];
}

const DIR = new URL('.', import.meta.url);

export function loadCases(): InputCase[] {
  const parsed = JSON.parse(readFileSync(new URL('inputs.json', DIR), 'utf8')) as { cases: InputCase[] };
  return parsed.cases;
}

export function loadHost(): { mandate: MandatePacket; order: OrderUnderReview } {
  const parsed = JSON.parse(readFileSync(new URL('host.json', DIR), 'utf8')) as OrderUnderReview & { mandate: MandatePacket };
  const { mandate, ...order } = parsed;
  return { mandate, order };
}

export function requestObject(prompt: string, documents: string) {
  return {
    model: M2,
    temperature: SHARED_PARAMS.temperature,
    seed: SHARED_PARAMS.seed,
    max_completion_tokens: SHARED_PARAMS.max_completion_tokens,
    reasoning_effort: SHARED_PARAMS.reasoning_effort,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'preflight_evidence_v1', strict: true, schema: COMBINED_SCHEMA },
    },
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: documents },
    ],
  };
}

export function promptText(name: PromptName): string {
  return name === 'current' ? CURRENT_PROMPT : CHANGED_PROMPT;
}

export function buildRequest(row: InputCase, name: PromptName) {
  const documents = JSON.stringify(row.documents);
  const body = requestObject(promptText(name), documents);
  const bytes = JSON.stringify(body);
  const inputTokens = estimatePromptTokens(bytes);
  const reservationUsd = (inputTokens * SHORT_INPUT_PER_MILLION + OUTPUT_BUDGET_TOKENS * SHORT_OUTPUT_PER_MILLION) / 1_000_000;
  return {
    caseId: row.caseId,
    prompt: name,
    body,
    bytes,
    requestSha256: sha256(bytes),
    promptSha256: sha256(promptText(name)),
    schemaSha256: sha256(JSON.stringify(COMBINED_SCHEMA)),
    inputTokens,
    reservationUsd,
  };
}

export function buildSendPlan() {
  const cases = loadCases();
  return SEND_ORDER.map(([caseId, prompt]) => {
    const row = cases.find(item => item.caseId === caseId);
    if (!row) throw new Error(`missing case ${caseId}`);
    return buildRequest(row, prompt);
  });
}
