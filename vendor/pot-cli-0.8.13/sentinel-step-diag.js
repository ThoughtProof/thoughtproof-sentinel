/**
 * Sentinel step diagnostics side channel (pot-cli 0.8.13 vendor patch).
 *
 * Diagnostics only. Nothing here feeds a verdict, score, threshold or
 * promotion decision. The patched evaluator records, per step, the model's
 * own score and predicate before the quote check (provenance + score floors)
 * and the score and predicate after it, plus a coded quote-check result.
 * The record is keyed by object identity of the ItemResult that evaluateItem
 * returns. No quote, reasoning, prompt or evidence text is stored.
 *
 * The store lives on globalThis under a registered symbol so the copy of this
 * file inside node_modules/pot-cli and the vendored copy imported by Sentinel
 * share one WeakMap even if both are loaded.
 */

const STORE_KEY = Symbol.for('thoughtproof.sentinel.step-diag.v1');

function store() {
  const g = globalThis;
  if (!g[STORE_KEY]) g[STORE_KEY] = new WeakMap();
  return g[STORE_KEY];
}

/** Top threshold for `faithful` in faithfulness mode (applyScoreFloors). */
const FAITHFUL_THRESHOLD = 0.75;
/** v2.2 supported band (SUPPORTED_THRESHOLD). */
const SUPPORTED_THRESHOLD = 0.5625;
/** v2.2 partial band (PARTIAL_THRESHOLD). */
const PARTIAL_THRESHOLD = 0.25;

const PREDICATE_ENUM = new Set([
  'faithful', 'partially_faithful', 'weakly_faithful', 'unfaithful',
  'supported', 'partial', 'unsupported', 'skipped',
]);
const STEP_ID_RE = /^step_\d{1,3}$/;

function finiteOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Step-level predicate band implied by a score, with the same boundaries
 * applyScoreFloors uses for the predicate remap. quotePresent=true gives the
 * band from the score alone (used for the pre-quote-check "Ausgangsurteil");
 * whether a quote was present or valid is reported separately by quote_check.
 */
export function stepPredicateBand(score, mode, checkedQuotePresent) {
  const s = finiteOrNull(score);
  if (s === null) return 'unknown';
  if (mode === 'faithfulness') {
    if (s >= FAITHFUL_THRESHOLD && checkedQuotePresent) return 'faithful';
    if (s >= SUPPORTED_THRESHOLD) return 'partially_faithful';
    if (s >= PARTIAL_THRESHOLD) return 'weakly_faithful';
    return 'unfaithful';
  }
  if (s === 0) return 'skipped';
  if (s >= SUPPORTED_THRESHOLD && checkedQuotePresent) return 'supported';
  if (s >= PARTIAL_THRESHOLD) return 'partial';
  return 'unsupported';
}

function hasViolation(violations, prefix) {
  return Array.isArray(violations) && violations.some((v) => typeof v === 'string' && v.startsWith(prefix));
}

function matchPath(violations) {
  if (!Array.isArray(violations)) return null;
  for (const v of violations) {
    if (typeof v !== 'string') continue;
    const m = /^PROV_TRACE: match_path=([a-z-]+)$/.exec(v);
    if (m) return m[1];
  }
  return null;
}

/**
 * Coded quote-check result for one Tier-2 step.
 * - not_applicable: Tier-1 fast reject (provenance skipped by the evaluator)
 * - invalid_span:   model quote present but not found in the evidence (PROV_FAIL_02)
 * - missing:        model omitted the quote and nothing was recovered (PROV_FAIL_01 if score >= 0.75)
 * - recovered:      model omitted the quote; a mandate span was recovered and checked
 * - too_short:      model quote present and matched, but under 10 chars (PROV_WARN_06)
 * - valid:          model quote present and matched
 */
export function classifyQuoteCheck({ tier1, modelQuotePresent, recovered, violations }) {
  if (tier1) return 'not_applicable';
  if (modelQuotePresent && hasViolation(violations, 'PROV_FAIL_02')) return 'invalid_span';
  if (!modelQuotePresent) return recovered ? 'recovered' : 'missing';
  if (hasViolation(violations, 'PROV_WARN_06')) return 'too_short';
  return 'valid';
}

function codedMatchPath(violations, quoteCheck) {
  if (quoteCheck === 'not_applicable') return 'not_applicable';
  const p = matchPath(violations);
  if (p === null) return quoteCheck === 'missing' ? 'no_quote' : 'unknown';
  const allowed = ['exact', 'whitespace-normalized', 'fuzzy-truncated', 'unicode-normalized', 'structural-unwrapped', 'no-match'];
  return allowed.includes(p) ? p : 'unknown';
}

/**
 * Build one step record. Inputs are the evaluator's own objects; only numbers,
 * booleans and coded enums are copied out.
 */
export function buildStepDiagRecord({ stepId, tier1, modelScore, modelPredicate, modelQuotePresent, recovered, violations, postScore, postPredicate, mode }) {
  const quoteCheck = classifyQuoteCheck({ tier1, modelQuotePresent, recovered, violations });
  const pre = finiteOrNull(modelScore);
  const post = finiteOrNull(postScore);
  const provenanceDowngrade = hasViolation(violations, 'PROV_FAIL_01') || hasViolation(violations, 'PROV_FAIL_02');
  let scoreChange = 'unknown';
  if (pre !== null && post !== null) {
    scoreChange = post < pre ? 'lowered' : post > pre ? 'raised' : 'unchanged';
  }
  return {
    step_id: typeof stepId === 'string' && STEP_ID_RE.test(stepId) ? stepId : 'other',
    tier1: tier1 === true,
    // Ausgangsurteil und Score vor der Zitatpruefung (model output, coerced quote only).
    pre_score: pre,
    // Quote presence is NOT folded in here; it is reported by quote_check.
    pre_predicate: stepPredicateBand(pre, mode, true),
    // Model-emitted predicate string, kept only if it is a known predicate enum.
    model_predicate: PREDICATE_ENUM.has(modelPredicate) ? modelPredicate : (modelPredicate == null ? null : 'other'),
    // Kodiertes Ergebnis der Zitatpruefung.
    quote_check: quoteCheck,
    quote_match_path: codedMatchPath(violations, quoteCheck),
    provenance_downgrade: provenanceDowngrade,
    // Urteil und Score nach der Zitatpruefung (after provenance downgrade + floors).
    post_score: post,
    post_predicate: PREDICATE_ENUM.has(postPredicate) ? postPredicate : (postPredicate == null ? null : 'other'),
    score_change: scoreChange,
  };
}

/** Attach diagnostics to the exact ItemResult object evaluateItem returns. */
export function recordEvaluatorStepDiag(resultObject, diag) {
  try {
    if (resultObject !== null && typeof resultObject === 'object') store().set(resultObject, diag);
  } catch {
    // diagnostics must never affect evaluation
  }
}

/** Read diagnostics for an ItemResult object (or undefined). */
export function readEvaluatorStepDiag(resultObject) {
  try {
    if (resultObject === null || typeof resultObject !== 'object') return undefined;
    return store().get(resultObject);
  } catch {
    return undefined;
  }
}
