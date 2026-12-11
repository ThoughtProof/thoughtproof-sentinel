/**
 * Step diagnostics log (diagnostics only).
 *
 * One compact JSON line per model on console.log (the sink Vercel captures
 * as runtime logs). Primary and secondary share `receipt_ref` and the
 * receipt correlation fields, so a truncated read of one line cannot hide
 * the other model's steps. Every emitted line stays under
 * STEP_DIAGNOSTICS_MAX_BYTES with four steps at the longest closed-enum
 * values.
 *
 * Step keys (short so four steps fit):
 *   i      step index
 *   sec    evidence section: trace | answer
 *   pre    score before the quote check
 *   pre_p  score-band predicate before the quote check
 *   mod_p  model-emitted predicate
 *   q      quote check: valid | invalid_span | missing | recovered |
 *          too_short | not_applicable
 *   path   match path
 *   prov   provenance code: PROV_FAIL_01 | PROV_FAIL_02 | PROV_FAIL_03 |
 *          PROV_WARN_06 | PROV_INFO_07
 *   m5     mode-5 signals, comma-joined: xline | midword | bridge
 *          (cross_line_fragment_tail, mid_word_termination, bridge_span_concat)
 *   qlen   quote length (UTF-16 code units), never the quote text
 *   down   provenance downgrade
 *   post   score after provenance + score floors
 *   post_p predicate after provenance + score floors
 *   chg    lowered | unchanged | raised
 *   t1     tier-1 fast reject
 *
 * Privacy: every string field is checked against a closed enum (otherwise
 * dropped or 'other'). The verification id is logged only as a salted-free
 * sha256 ref, the same scheme as the [sentinel/kind-gate] log. No quote,
 * reasoning, prompt, claim, evidence, or mandate text is copied into the line.
 *
 * This module is read-only with respect to the response: it never mutates
 * inputs and its failures are swallowed.
 */

import { createHash } from 'crypto';
import type { CascadeStepDiagnostics } from './cascade.js';

export const STEP_DIAGNOSTICS_EVENT = 'sentinel.step_diagnostics.v1';
/** Runtime-log read budget. Every emitted line must stay strictly under this. */
export const STEP_DIAGNOSTICS_MAX_BYTES = 1800;
export const QUOTE_LEN_CAP = 1_000_000;

const MODEL_ENUM = new Set(['serv-nano', 'serv-swift', 'serv-pro']);
const ROLE_ENUM = new Set(['solo', 'primary', 'secondary']);
const MODE_ENUM = new Set([
  'handoff',
  'plan_revision',
  'memory_write',
  'output_synthesis',
  'trade_execution',
  'trade_reasoning',
  'action_authorization',
]);
const TIER_ENUM = new Set(['checkpoint', 'standard', 'swift', 'pro']);
const INTERNAL_VERDICT_ENUM = new Set(['ALLOW', 'CONDITIONAL_ALLOW', 'HOLD', 'BLOCK']);
const PUBLIC_VERDICT_ENUM = new Set(['ALLOW', 'BLOCK', 'UNCERTAIN']);
const CASCADE_REASON_ENUM = new Set([
  'cascade_disabled',
  'confirmed_block',
  'disagreement_hold',
  'primary_block',
  'primary_block_rejected',
  'primary_error_fallback',
  'primary_hold',
  'secondary_error_fallback',
  'agreement_conditional_allow',
  'agreement_allow',
  'disagreement_conditional_hold',
]);
const PROMOTION_REASON_ENUM = new Set([
  'not_action_authorization',
  'already_allow',
  'already_block',
  'primary_block_disagreement',
  'primary_error_fail_closed',
  'conditional_allow_no_machine_proof',
  'steps_not_all_pass',
  'promoted_all_steps_pass',
  'no_promote_path',
  'objective_mismatch_fail_closed',
  'unclassified_abstention_fail_closed',
  'local_command_blocked',
  'local_command_abstention',
  'engine_budget_exhausted',
  'inferential_step_promoted',
  'post_execution_evidence_review',
]);
const PREDICATE_ENUM = new Set([
  'faithful',
  'partially_faithful',
  'weakly_faithful',
  'unfaithful',
  'supported',
  'partial',
  'unsupported',
  'skipped',
  'unknown',
]);
const QUOTE_CHECK_ENUM = new Set(['valid', 'invalid_span', 'missing', 'recovered', 'too_short', 'not_applicable']);
const MATCH_PATH_ENUM = new Set([
  'exact',
  'whitespace-normalized',
  'fuzzy-truncated',
  'unicode-normalized',
  'structural-unwrapped',
  'no-match',
  'no_quote',
  'not_applicable',
  'unknown',
]);
const SCORE_CHANGE_ENUM = new Set(['lowered', 'unchanged', 'raised', 'unknown']);
const PROV_CODE_ENUM = new Set(['PROV_FAIL_01', 'PROV_FAIL_02', 'PROV_FAIL_03', 'PROV_WARN_06', 'PROV_INFO_07']);
const SECTION_ENUM = new Set(['trace', 'answer']);
const MODE5_ORDER = ['xline', 'midword', 'bridge'] as const;
const MODE5_ENUM = new Set<string>(MODE5_ORDER);
const STEP_ID_RE = /^step_(\d{1,3})$/;

function coded(value: unknown, allowed: Set<string>): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && allowed.has(value) ? value : 'other';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function quoteLen(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return Math.min(value, QUOTE_LEN_CAP);
}

function provCode(value: unknown): string | null {
  return typeof value === 'string' && PROV_CODE_ENUM.has(value) ? value : null;
}

function sectionCode(value: unknown): string | null {
  return typeof value === 'string' && SECTION_ENUM.has(value) ? value : null;
}

/** Accept a canonical string or a list of tokens. Unknown tokens are dropped. */
function mode5Code(value: unknown): string | null {
  const tokens = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const present = new Set<string>();
  for (const token of tokens) {
    if (typeof token === 'string' && MODE5_ENUM.has(token)) present.add(token);
  }
  const ordered = MODE5_ORDER.filter((t) => present.has(t));
  return ordered.length > 0 ? ordered.join(',') : null;
}

/** Same scheme as the [sentinel/kind-gate] log ref. */
export function stepDiagnosticsRef(id: string): string {
  return 'ref_' + createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 32);
}

export interface StepDiagnosticsLogInput {
  verificationId: string;
  mode: string;
  tier: string;
  cascadeReason: string | null | undefined;
  internalVerdict: unknown;
  publicVerdict: unknown;
  promotionReason: string | null | undefined;
  stepModel: string | null | undefined;
  models: CascadeStepDiagnostics[] | undefined;
}

export interface StepDiagnosticsStepLine {
  step_id: string;
  i: number | null;
  sec: string | null;
  pre: number | null;
  pre_p: string | null;
  mod_p: string | null;
  q: string | null;
  path: string | null;
  prov: string | null;
  m5: string | null;
  qlen: number | null;
  down: boolean | null;
  post: number | null;
  post_p: string | null;
  chg: string | null;
  t1: boolean | null;
}

/** One model. Several of these share one receipt_ref. */
export interface StepDiagnosticsLine {
  event: typeof STEP_DIAGNOSTICS_EVENT;
  receipt_ref: string;
  mode: string | null;
  tier: string | null;
  cascade_reason: string | null;
  internal_verdict: string | null;
  public_verdict: string | null;
  promotion_reason: string | null;
  receipt_step_model: string | null;
  role: string | null;
  model: string | null;
  captured: boolean;
  model_verdict: string | null;
  mandate_conflict: boolean | null;
  steps: StepDiagnosticsStepLine[];
}

function metaFor(metas: unknown, stepId: string): Record<string, unknown> | undefined {
  if (!Array.isArray(metas)) return undefined;
  for (const raw of metas) {
    if (raw === null || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    if (m.step_id === stepId) return m;
  }
  return undefined;
}

function stepLine(raw: unknown, meta: Record<string, unknown> | undefined): StepDiagnosticsStepLine {
  const s = (raw ?? {}) as Record<string, unknown>;
  const stepId = typeof s.step_id === 'string' && STEP_ID_RE.test(s.step_id) ? s.step_id : 'other';
  const idx = STEP_ID_RE.exec(stepId);
  return {
    step_id: stepId,
    i: idx ? Number(idx[1]) : null,
    sec: sectionCode(meta?.section),
    pre: num(s.pre_score),
    pre_p: coded(s.pre_predicate, PREDICATE_ENUM),
    mod_p: coded(s.model_predicate, PREDICATE_ENUM),
    q: coded(s.quote_check, QUOTE_CHECK_ENUM),
    path: coded(s.quote_match_path, MATCH_PATH_ENUM),
    prov: provCode(meta?.prov_code),
    m5: mode5Code(meta?.mode5),
    qlen: quoteLen(meta?.quote_len),
    down: bool(s.provenance_downgrade),
    post: num(s.post_score),
    post_p: coded(s.post_predicate, PREDICATE_ENUM),
    chg: coded(s.score_change, SCORE_CHANGE_ENUM),
    t1: bool(s.tier1),
  };
}

function modelLine(
  shared: Omit<StepDiagnosticsLine, 'role' | 'model' | 'captured' | 'model_verdict' | 'mandate_conflict' | 'steps'>,
  raw: CascadeStepDiagnostics | undefined,
): StepDiagnosticsLine {
  const d = (raw?.diag ?? undefined) as Record<string, unknown> | undefined;
  const steps = d && Array.isArray(d.steps) ? (d.steps as unknown[]) : [];
  return {
    ...shared,
    role: coded(raw?.role, ROLE_ENUM),
    model: coded(raw?.model, MODEL_ENUM),
    captured: d !== undefined,
    model_verdict: d ? coded(d.model_verdict, INTERNAL_VERDICT_ENUM) : null,
    mandate_conflict: d ? bool(d.mandate_conflict) : null,
    steps: steps.map((step) => stepLine(step, metaFor(raw?.quoteMeta, stepIdOf(step)))),
  };
}

function stepIdOf(raw: unknown): string {
  const s = (raw ?? {}) as Record<string, unknown>;
  return typeof s.step_id === 'string' && STEP_ID_RE.test(s.step_id) ? s.step_id : 'other';
}

/** One line per model. An empty model list still emits the receipt correlation. */
export function buildStepDiagnosticsLines(input: StepDiagnosticsLogInput): StepDiagnosticsLine[] {
  const shared = {
    event: STEP_DIAGNOSTICS_EVENT,
    receipt_ref: stepDiagnosticsRef(input.verificationId),
    mode: coded(input.mode, MODE_ENUM),
    tier: coded(input.tier, TIER_ENUM),
    cascade_reason: coded(input.cascadeReason, CASCADE_REASON_ENUM),
    internal_verdict: coded(input.internalVerdict, INTERNAL_VERDICT_ENUM),
    public_verdict: coded(input.publicVerdict, PUBLIC_VERDICT_ENUM),
    promotion_reason: coded(input.promotionReason, PROMOTION_REASON_ENUM),
    receipt_step_model: coded(input.stepModel, MODEL_ENUM),
  } as const;
  const models = input.models ?? [];
  if (models.length === 0) return [modelLine(shared, undefined)];
  return models.map((m) => modelLine(shared, m));
}

/** Emit one JSON line per model. Never throws. */
export function logStepDiagnostics(
  input: StepDiagnosticsLogInput,
  log: (line: string) => void = (line) => console.log(line),
): void {
  try {
    for (const line of buildStepDiagnosticsLines(input)) {
      log(JSON.stringify(line));
    }
  } catch {
    // diagnostics only
  }
}
