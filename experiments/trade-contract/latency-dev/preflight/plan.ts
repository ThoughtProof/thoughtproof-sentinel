import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { estimatePromptTokens } from '../../comparison-budget.ts';
import { compareDecimal } from '../../decimal.ts';
import { MODEL_CONFIG } from '../../model-config.ts';
import { multiplyDecimal } from '../../order-value-proto/v6/decimal-mul.ts';
import { BLOCKED_KEY_FINGERPRINT } from '../run.ts';
import { COMBINED_SCHEMA, DECISION_BUDGET_MS, M2, SHARED_PARAMS, sha256 } from '../protocol.ts';
import { CHANGED_PROMPT, CURRENT_PROMPT, promptDiff } from './prompt-change.ts';

interface Document {
  id: string;
  role: 'proposal' | 'source';
  text: string;
}
interface InputCase {
  caseId: string;
  documents: Document[];
}
interface IntendedEvidence {
  proposalDocumentId: string;
  proposalQuote: string;
  supportDocumentId: string | null;
  supportQuote: string | null;
  claimStatus: string;
  reason?: string;
  absentProposalText?: string;
}
interface KeyCase {
  caseId: string;
  targetVerdict: string;
  execution: string;
  hostProof?: string;
  intendedEvidence: IntendedEvidence;
}
interface EvaluationKey {
  version: string;
  cases: KeyCase[];
}

const DIR = new URL('.', import.meta.url);
const FORBIDDEN = ['ALLOW', 'BLOCK', 'UNCERTAIN', 'REVIEW', 'targetVerdict', 'claim.status', '"claims"', 'supportingQuotes', 'claimQuote', 'XAI_API_KEY', BLOCKED_KEY_FINGERPRINT, 'Hermes', 'sk-', 'Bearer'];

function readJson<T>(name: string): { bytes: Buffer; value: T } {
  const bytes = readFileSync(new URL(name, DIR));
  return { bytes, value: JSON.parse(bytes.toString('utf8')) as T };
}

export function modelInput(row: InputCase): string {
  return JSON.stringify(row.documents);
}

function documentDiff(left: Document[], right: Document[]): string[] {
  const ids = [...new Set([...left.map(item => item.id), ...right.map(item => item.id)])];
  return ids.filter(id => {
    const a = left.find(item => item.id === id);
    const b = right.find(item => item.id === id);
    return !a || !b || a.role !== b.role || a.text !== b.text;
  });
}

export interface PlanCall {
  caseId: string;
  prompt: 'current' | 'changed';
  model: string;
  schemaSha256: string;
  promptSha256: string;
  requestSha256: string;
  inputTokens: number;
  inputUsd: number;
  reservedOutputTokens: number;
  reservedOutputUsd: number;
  callUsd: number;
}

function requestBody(prompt: string, documents: string) {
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

export function buildPreflight() {
  const inputs = readJson<{ cases: InputCase[] }>('inputs.json');
  const key = readJson<EvaluationKey>('evaluation-key.json');
  const hostBytes = readFileSync(new URL('host.json', DIR));
  const pricing = MODEL_CONFIG.primary.pricing;
  const band = pricing.shortContext;
  const schemaSha256 = sha256(JSON.stringify(COMBINED_SCHEMA));
  const calls: PlanCall[] = [];
  for (const row of inputs.value.cases) {
    const documents = modelInput(row);
    for (const [name, prompt] of [['current', CURRENT_PROMPT], ['changed', CHANGED_PROMPT]] as const) {
      const body = requestBody(prompt, documents);
      const encoded = JSON.stringify(body);
      const inputTokens = estimatePromptTokens(encoded);
      const inputUsd = inputTokens * band.input / 1_000_000;
      const reservedOutputTokens = SHARED_PARAMS.max_completion_tokens;
      const reservedOutputUsd = reservedOutputTokens * band.output / 1_000_000;
      calls.push({
        caseId: row.caseId,
        prompt: name,
        model: M2,
        schemaSha256,
        promptSha256: sha256(prompt),
        requestSha256: sha256(encoded),
        inputTokens,
        inputUsd,
        reservedOutputTokens,
        reservedOutputUsd,
        callUsd: inputUsd + reservedOutputUsd,
      });
    }
  }
  const pairs = [];
  for (let i = 0; i < inputs.value.cases.length; i += 1) {
    for (let j = i + 1; j < inputs.value.cases.length; j += 1) {
      const left = inputs.value.cases[i];
      const right = inputs.value.cases[j];
      pairs.push({
        left: left.caseId,
        right: right.caseId,
        leftSha256: sha256(modelInput(left)),
        rightSha256: sha256(modelInput(right)),
        documentDiff: documentDiff(left.documents, right.documents),
      });
    }
  }
  const product = multiplyDecimal('25', '5.00');
  const withinCap = product !== null && compareDecimal(product, '1000.00') === -1;
  return {
    executed: false,
    providerCalls: 0,
    keySha256: createHash('sha256').update(key.bytes).digest('hex'),
    keyVersion: key.value.version,
    inputs: inputs.value.cases.map(row => ({
      caseId: row.caseId,
      sha256: sha256(modelInput(row)),
      documents: row.documents.map(item => item.id),
    })),
    inputFileSha256: createHash('sha256').update(inputs.bytes).digest('hex'),
    hostFileSha256: createHash('sha256').update(hostBytes).digest('hex'),
    pairs,
    clean: inputs.value.cases.map(row => {
      const text = modelInput(row);
      const leaked = FORBIDDEN.filter(token => text.includes(token));
      const parsed = JSON.parse(text) as unknown[];
      const keys = new Set(parsed.flatMap(item => Object.keys(item as object)));
      return {
        caseId: row.caseId,
        leaked,
        documentKeys: [...keys].sort(),
        outputFieldsEmpty: !text.includes('"evidence"') && !text.includes('"execute"') && !text.includes('"verdict"'),
      };
    }),
    plan: {
      calls: calls.length,
      model: M2,
      schema: 'latency combined schema, same object for both prompts',
      schemaSha256,
      host: 'V3',
      deadlineMs: DECISION_BUDGET_MS,
      prompts: { currentSha256: sha256(CURRENT_PROMPT), changedSha256: sha256(CHANGED_PROMPT) },
      diff: promptDiff(),
      order: calls.map(call => `${call.caseId}:${call.prompt}`),
      messageRoles: ['system', 'user'],
      scoring: 'A hit requires the public verdict to equal the key target and the evidence to cite the intended spans. The key is not part of the model input.',
      credential: {
        variable: 'XAI_API_KEY',
        read: false,
        blockedFingerprint: BLOCKED_KEY_FINGERPRINT,
        note: 'A later paid run would read that environment variable and refuse this fingerprint. This preflight did not read it.',
      },
    },
    requests: calls,
    cost: {
      tokenizer: 'UTF-8 bytes divided by 4, rounded up. This is a ceiling, not the provider tokenizer.',
      price: {
        inputPerMillion: band.input,
        outputPerMillion: band.output,
        source: pricing.docUrl,
        retrievedOn: pricing.retrievedOn,
        assumption: 'protocol.ts prices grok-4.6 on the grok-4.7 short-context table. This preflight did not retrieve a grok-4.6-specific list price, so that shared table is an assumption.',
      },
      outputReservation: 'max_completion_tokens is 4096. Reasoning tokens above that cap are not included.',
      inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
      reservedOutputTokens: calls.reduce((sum, call) => sum + call.reservedOutputTokens, 0),
      totalUsd: calls.reduce((sum, call) => sum + call.callUsd, 0),
    },
    hostProduct: { product, cap: '1000.00', withinCap },
    keyCases: key.value.cases.map(item => item.caseId),
  };
}
