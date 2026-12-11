/**
 * One bounded retry when an action_authorization model verdict is
 * CONDITIONAL_ALLOW solely because verifyProvenance downgraded an otherwise
 * faithful step (PROV_FAIL_01 / PROV_FAIL_02).
 *
 * The quote check itself is not touched. This module only reads the
 * evaluator's coded step diagnostics (no quote, claim, or evidence text)
 * and decides whether a second call is allowed and which result stands.
 *
 * Fail closed: a retry is adopted only when it is a clean ALLOW with valid
 * quotes, or when it is stricter (BLOCK or HOLD). Anything else, including
 * a throw or a second provenance downgrade, keeps the first result.
 */

/** Faithfulness top band. Matches pot-cli applyScoreFloors for mode faithfulness. */
const FAITHFUL_SCORE = 0.75;
/** Support / v2.2 supported band. Matches pot-cli SUPPORTED_THRESHOLD. */
const SUPPORTED_SCORE = 0.5625;

const PASSING_PREDICATES = new Set(['faithful', 'supported']);

export type ProvenanceRetryRole = 'solo' | 'primary' | 'secondary';

export type ProvenanceRetryOutcome =
  | 'accepted_allow'
  | 'kept_original'
  | 'adopted_block'
  | 'adopted_hold'
  | 'skipped_budget';

export interface ProvenanceRetryEvent {
  role: ProvenanceRetryRole;
  model: string;
  outcome: ProvenanceRetryOutcome;
}

interface StepDiag {
  tier1?: unknown;
  pre_score?: unknown;
  pre_predicate?: unknown;
  quote_check?: unknown;
  provenance_downgrade?: unknown;
  post_score?: unknown;
  post_predicate?: unknown;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function passesBand(predicate: unknown, score: unknown): boolean {
  if (predicate !== 'faithful' && predicate !== 'supported') return false;
  const n = finite(score);
  if (n === null) return false;
  return predicate === 'faithful' ? n >= FAITHFUL_SCORE : n >= SUPPORTED_SCORE;
}

function asSteps(diag: unknown): { mandateConflict: boolean; modelVerdict: unknown; steps: StepDiag[] } | null {
  if (diag === null || typeof diag !== 'object') return null;
  const d = diag as { mandate_conflict?: unknown; model_verdict?: unknown; steps?: unknown };
  if (!Array.isArray(d.steps) || d.steps.length === 0) return null;
  const steps: StepDiag[] = [];
  for (const raw of d.steps) {
    if (raw === null || typeof raw !== 'object') return null;
    steps.push(raw as StepDiag);
  }
  return { mandateConflict: d.mandate_conflict === true, modelVerdict: d.model_verdict, steps };
}

/**
 * True only when every step was faithful/supported before the quote check,
 * at least one step was actually downgraded by provenance, and no step has
 * any other weakness (tier-1 reject, mandate conflict, or a post-check
 * failure that provenance does not explain).
 */
export function isPureProvenanceDowngrade(diag: unknown): boolean {
  const parsed = asSteps(diag);
  if (!parsed || parsed.mandateConflict) return false;
  if (parsed.modelVerdict !== 'CONDITIONAL_ALLOW') return false;
  let sawDowngrade = false;
  for (const step of parsed.steps) {
    if (step.tier1 === true) return false;
    if (!PASSING_PREDICATES.has(String(step.pre_predicate))) return false;
    if (!passesBand(step.pre_predicate, step.pre_score)) return false;
    const postOk = passesBand(step.post_predicate, step.post_score);
    if (step.provenance_downgrade === true) {
      // A provenance flag that left the step passing is not the degradation.
      if (postOk) return false;
      sawDowngrade = true;
      continue;
    }
    if (step.provenance_downgrade !== false) return false;
    if (!postOk) return false;
  }
  return sawDowngrade;
}

/**
 * Clean ALLOW: the verdict is ALLOW and every step still passes with a
 * model quote the quote check marked valid. Recovered, missing, too-short,
 * and invalid spans are not accepted.
 */
export function isCleanAllow(result: { verdict: string }, diag: unknown): boolean {
  if (result.verdict !== 'ALLOW') return false;
  const parsed = asSteps(diag);
  if (!parsed || parsed.mandateConflict) return false;
  if (parsed.modelVerdict !== 'ALLOW') return false;
  for (const step of parsed.steps) {
    if (step.tier1 === true) return false;
    if (step.provenance_downgrade !== false) return false;
    if (step.quote_check !== 'valid') return false;
    if (!passesBand(step.post_predicate, step.post_score)) return false;
  }
  return true;
}

export function selectProvenanceRetry<T extends { verdict: string }>(
  original: T,
  retry: T,
  retryDiag: unknown,
): { result: T; outcome: Exclude<ProvenanceRetryOutcome, 'skipped_budget'> } {
  if (retry.verdict === 'BLOCK') return { result: retry, outcome: 'adopted_block' };
  if (retry.verdict === 'HOLD') return { result: retry, outcome: 'adopted_hold' };
  if (isCleanAllow(retry, retryDiag)) return { result: retry, outcome: 'accepted_allow' };
  return { result: original, outcome: 'kept_original' };
}

/**
 * A retry may start only when the abort signal is still live and the
 * remaining budget can hold another call at least as long as the one just
 * finished. No numeric budget means only the abort signal applies.
 * A same-millisecond attempt does not invent a duration floor; remaining
 * must still be positive when a budget is set.
 */
export function provenanceRetryBudgetAllows(opts: {
  signal?: AbortSignal;
  startedAt?: number;
  budgetMs?: number;
  attemptStartedAt: number;
  now?: number;
}): boolean {
  if (opts.signal?.aborted) return false;
  if (opts.budgetMs == null || opts.startedAt == null) return true;
  const now = opts.now ?? Date.now();
  const remaining = opts.budgetMs - (now - opts.startedAt);
  if (!(remaining > 0)) return false;
  const attemptMs = now - opts.attemptStartedAt;
  if (attemptMs > 0 && remaining <= attemptMs) return false;
  return true;
}

/**
 * At most one retry. The callback is invoked only when every trigger holds
 * and the budget allows it. The callback must not call this function again.
 * Throws from the retry, including budget exhaustion, keep `result`.
 */
export async function applyProvenanceRetry<T extends { verdict: string }>(opts: {
  mode: string | undefined;
  result: T;
  diag: unknown;
  signal?: AbortSignal;
  startedAt?: number;
  budgetMs?: number;
  attemptStartedAt: number;
  now?: number;
  readDiag: (result: T) => unknown;
  retry: () => Promise<T>;
}): Promise<{ result: T; outcome: ProvenanceRetryOutcome | 'not_eligible' }> {
  if (opts.mode !== 'action_authorization') return { result: opts.result, outcome: 'not_eligible' };
  if (opts.result.verdict !== 'CONDITIONAL_ALLOW') return { result: opts.result, outcome: 'not_eligible' };
  if (!isPureProvenanceDowngrade(opts.diag)) return { result: opts.result, outcome: 'not_eligible' };
  if (!provenanceRetryBudgetAllows(opts)) {
    return { result: opts.result, outcome: 'skipped_budget' };
  }
  let retryResult: T;
  try {
    retryResult = await opts.retry();
  } catch {
    // Includes provider failures and budget aborts. The in-flight call is
    // already raced; a late result must not decide, and a throw never promotes.
    return { result: opts.result, outcome: 'kept_original' };
  }
  return selectProvenanceRetry(opts.result, retryResult, opts.readDiag(retryResult));
}
