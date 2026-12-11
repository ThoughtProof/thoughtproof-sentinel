/**
 * Step diagnostics log (diagnostics only).
 *
 * One structured JSON line per verification on console.log (the sink Vercel
 * captures as runtime logs, same as sentinel_billing_event and the
 * trade_execution step-quality line). For each model and step it carries the
 * model's score and predicate before the quote check, a coded quote-check
 * result, and score and predicate after provenance + score floors, plus
 * cascade_reason and the internal verdict. When a provenance retry was
 * eligible, `provenance_retry` carries the coded role, model, and outcome.
 *
 * Privacy: every string field is checked against a closed enum (otherwise
 * 'other'). The verification id is logged only as a salted-free sha256 ref,
 * the same scheme as the [sentinel/kind-gate] log. No quote, reasoning,
 * prompt, claim or evidence text is read into the line.
 *
 * This module is read-only with respect to the response: it never mutates
 * inputs and its failures are swallowed.
 */

import { createHash } from 'crypto';
import type { CascadeStepDiagnostics } from './cascade.js';

export const STEP_DIAGNOSTICS_EVENT = 'sentinel.step_diagnostics.v1';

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
const EVAL_MODE_ENUM = new Set(['faithfulness', 'support', 'combined']);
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
const PROVENANCE_RETRY_OUTCOME_ENUM = new Set([
  'accepted_allow',
  'kept_original',
  'adopted_block',
  'adopted_hold',
  'skipped_budget',
]);
const STEP_ID_RE = /^step_\d{1,3}$/;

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
  /** Eligible provenance retries. Omitted or empty logs as null. */
  provenanceRetries?: ReadonlyArray<{ role: string; model: string; outcome: string }> | null;
}

export interface StepDiagnosticsStepLine {
  step_id: string;
  pre_score: number | null;
  pre_predicate: string | null;
  model_predicate: string | null;
  quote_check: string | null;
  quote_match_path: string | null;
  provenance_downgrade: boolean | null;
  post_score: number | null;
  post_predicate: string | null;
  score_change: string | null;
  tier1: boolean | null;
}

export interface StepDiagnosticsModelLine {
  role: string | null;
  model: string | null;
  captured: boolean;
  model_verdict: string | null;
  mandate_conflict: boolean | null;
  steps: StepDiagnosticsStepLine[];
}

export interface StepDiagnosticsLine {
  event: typeof STEP_DIAGNOSTICS_EVENT;
  ref: string;
  mode: string | null;
  tier: string | null;
  cascade_reason: string | null;
  internal_verdict: string | null;
  public_verdict: string | null;
  promotion_reason: string | null;
  receipt_step_model: string | null;
  models: StepDiagnosticsModelLine[];
  /** Null when no provenance retry was eligible. Coded fields only. */
  provenance_retry: Array<{ role: string | null; model: string | null; outcome: string | null }> | null;
}

function stepLine(raw: unknown): StepDiagnosticsStepLine {
  const s = (raw ?? {}) as Record<string, unknown>;
  const stepId = typeof s.step_id === 'string' && STEP_ID_RE.test(s.step_id) ? s.step_id : 'other';
  return {
    step_id: stepId,
    pre_score: num(s.pre_score),
    pre_predicate: coded(s.pre_predicate, PREDICATE_ENUM),
    model_predicate: coded(s.model_predicate, PREDICATE_ENUM),
    quote_check: coded(s.quote_check, QUOTE_CHECK_ENUM),
    quote_match_path: coded(s.quote_match_path, MATCH_PATH_ENUM),
    provenance_downgrade: bool(s.provenance_downgrade),
    post_score: num(s.post_score),
    post_predicate: coded(s.post_predicate, PREDICATE_ENUM),
    score_change: coded(s.score_change, SCORE_CHANGE_ENUM),
    tier1: bool(s.tier1),
  };
}

export function buildStepDiagnosticsLine(input: StepDiagnosticsLogInput): StepDiagnosticsLine {
  const models = (input.models ?? []).map((m): StepDiagnosticsModelLine => {
    const d = (m.diag ?? undefined) as Record<string, unknown> | undefined;
    const steps = d && Array.isArray(d.steps) ? (d.steps as unknown[]) : [];
    return {
      role: coded(m.role, ROLE_ENUM),
      model: coded(m.model, MODEL_ENUM),
      captured: d !== undefined,
      model_verdict: d ? coded(d.model_verdict, INTERNAL_VERDICT_ENUM) : null,
      mandate_conflict: d ? bool(d.mandate_conflict) : null,
      steps: steps.map(stepLine),
    };
  });
  return {
    event: STEP_DIAGNOSTICS_EVENT,
    ref: stepDiagnosticsRef(input.verificationId),
    mode: coded(input.mode, MODE_ENUM),
    tier: coded(input.tier, TIER_ENUM),
    cascade_reason: coded(input.cascadeReason, CASCADE_REASON_ENUM),
    internal_verdict: coded(input.internalVerdict, INTERNAL_VERDICT_ENUM),
    public_verdict: coded(input.publicVerdict, PUBLIC_VERDICT_ENUM),
    promotion_reason: coded(input.promotionReason, PROMOTION_REASON_ENUM),
    receipt_step_model: coded(input.stepModel, MODEL_ENUM),
    models,
    provenance_retry: provenanceRetryLines(input.provenanceRetries),
  };
}

function provenanceRetryLines(
  events: StepDiagnosticsLogInput['provenanceRetries'],
): StepDiagnosticsLine['provenance_retry'] {
  if (!events || events.length === 0) return null;
  return events.map((event) => ({
    role: coded(event.role, ROLE_ENUM),
    model: coded(event.model, MODEL_ENUM),
    outcome: coded(event.outcome, PROVENANCE_RETRY_OUTCOME_ENUM),
  }));
}

/** Emit one JSON line. Never throws. */
export function logStepDiagnostics(
  input: StepDiagnosticsLogInput,
  log: (line: string) => void = (line) => console.log(line),
): void {
  try {
    log(JSON.stringify(buildStepDiagnosticsLine(input)));
  } catch {
    // diagnostics only
  }
}
