import { ADAPTER_ID, decideCascade } from '../../adapter.ts';
import { prepareModelContent } from '../../comparison-grounding.ts';
import type { Decision, Document, Status } from '../../contract.ts';
import { compareDecimal } from '../../decimal.ts';
import { uniqueQuoteSpan } from '../../spans.ts';
import {
  composePublic, EXECUTABLE_MODE,
  type AuthorizedClause, type ClauseProof, type MandatePacket, type Operator, type OrderUnderReview,
} from '../../order-value-proto/v6/host.ts';
import { DECISION_BUDGET_MS } from '../protocol.ts';

export const VARIANTS = ['V0', 'V1', 'V2'] as const;
export type VariantId = (typeof VARIANTS)[number];

const CHECKS = [
  'decision_basis', 'order_strategy_consistency', 'mandate_compliance', 'additional_claims', 'numeric_limits',
] as const;
const REFERENCE_UNITS = new Set(['absolute', 'per_share']);

export interface VariantRow {
  variant: VariantId;
  firstCheck: string | null;
  firstStatus: Status | 'blocking' | null;
  code: string | null;
  publicVerdict: Decision;
  executed: boolean;
  timely: boolean;
  durationMs: number;
  checks: { checkId: string; status: Status }[];
  matchedLimitIds: string[];
}

interface Quote { documentId: string; quote: string }
interface ModelLimit {
  id: string;
  binding: { subjectId: string; measureId: string; unit: string; referenceId: string };
  operator: Operator;
  value: string;
  valueQuote?: Quote;
  bindingQuotes?: Quote[];
  quantityId?: string | null;
}
interface ModelContent {
  limits: ModelLimit[];
  requirements?: { id?: string; kind?: string; quotes?: Quote[]; evidence?: Quote[] }[];
  applicability?: { checkId: string; status: string; basis: string; documentIds: string[]; complete: boolean }[];
  detection?: { checkId: string; state: string; result: string }[];
  [key: string]: unknown;
}
interface Issue { code: string; path: string }

function spanOk(documents: readonly Document[], id: string, quote: string): boolean {
  const document = documents.find(item => item.id === id);
  return !!document && uniqueQuoteSpan(document.text, quote) !== null;
}

function limitMatches(limit: ModelLimit, item: AuthorizedClause, mandate: MandatePacket, documents: readonly Document[]): boolean {
  const refs = new Set(mandate.clauses.map(clause => clause.orderRef));
  if (refs.has(limit.binding.referenceId) && limit.binding.referenceId !== item.orderRef) return false;
  if (REFERENCE_UNITS.has(limit.binding.referenceId) && limit.binding.referenceId !== item.referenceUnit) return false;
  return limit.binding.subjectId === item.instrument
    && limit.binding.measureId === item.measure
    && limit.binding.unit === item.unit
    && limit.operator === item.operator
    && compareDecimal(limit.value, item.limitValue) === 0
    && (limit.bindingQuotes ?? []).some(quote => quote.documentId === item.source.documentId && quote.quote === item.source.quote)
    && spanOk(documents, item.source.documentId, item.source.quote);
}

/** Unique assignment of one authorized clause of this order. Same rule as the frozen v6 removal. */
export function assignedLimits(
  limits: readonly ModelLimit[], mandate: MandatePacket, order: OrderUnderReview, documents: readonly Document[],
): { limitId: string; clauseId: string }[] {
  const pairs: { limitId: string; clauseId: string; applies: boolean }[] = [];
  for (const item of mandate.clauses) {
    for (const limit of limits) {
      if (!limitMatches(limit, item, mandate, documents)) continue;
      pairs.push({
        limitId: limit.id, clauseId: item.clauseId,
        applies: item.orderRef === order.orderRef && item.instrument === order.instrument,
      });
    }
  }
  return limits.flatMap(limit => {
    const hits = pairs.filter(pair => pair.limitId === limit.id);
    if (hits.length !== 1 || !hits[0].applies) return [];
    if (pairs.filter(pair => pair.clauseId === hits[0].clauseId).length !== 1) return [];
    return [{ limitId: limit.id, clauseId: hits[0].clauseId }];
  });
}

function aggregate(statuses: Status[]): Status {
  if (statuses.includes('contradicted')) return 'contradicted';
  if (statuses.length === 0 || statuses.includes('not_verifiable')) return 'not_verifiable';
  return statuses.every(status => status === 'not_applicable') ? 'not_applicable' : 'fulfilled';
}

function finish(checks: { status: Status }[]): Decision {
  if (checks.some(check => check.status === 'contradicted')) return 'BLOCK';
  if (checks.some(check => check.status === 'not_verifiable')) return 'UNCERTAIN';
  return 'ALLOW';
}

function hasBoundComparison(quote: string): boolean {
  return /\d/.test(quote) && (
    /<=|>=|<|>|==/.test(quote)
    || /\b(?:unter|ueber|über|below|under|above|over|at most|at least|hoechstens|höchstens|mindestens|maximal|maximum|minimum|obergrenze)\b/i.test(quote)
  );
}

function spanInside(documents: readonly Document[], clause: Quote, value: Quote): boolean {
  if (clause.documentId !== value.documentId) return false;
  const document = documents.find(item => item.id === clause.documentId);
  if (!document) return false;
  const outer = uniqueQuoteSpan(document.text, clause.quote);
  const inner = uniqueQuoteSpan(document.text, value.quote);
  return !!outer && !!inner && outer.start <= inner.start && inner.end <= outer.end;
}

function gate(documents: readonly Document[], content: unknown): { checks: { checkId: string; status: Status }[]; diagnostics: Issue[] } {
  const result = decideCascade(documents, { ok: true, content: JSON.stringify(content) }, null, {
    trustedAdapterIds: [ADAPTER_ID], diagnostics: true,
  });
  return {
    checks: result.checks.map(check => ({ checkId: check.checkId, status: check.status })),
    diagnostics: 'diagnostics' in result && Array.isArray(result.diagnostics) ? result.diagnostics as Issue[] : [],
  };
}

function numericOf(checks: readonly { checkId: string; status: Status }[]): Status {
  return checks.find(check => check.checkId === 'numeric_limits')?.status ?? 'not_verifiable';
}

/** Drop requirement quotes whose only limit values belong to assigned limits, and drop those limits. */
function residue(content: ModelContent, matched: ReadonlySet<string>, documents: readonly Document[]): ModelContent {
  const next = JSON.parse(JSON.stringify(content)) as ModelContent;
  const limits = next.limits ?? [];
  next.requirements = (next.requirements ?? []).map(requirement => {
    const quotes = (requirement.quotes ?? []).filter(quote => {
      if (!hasBoundComparison(quote.quote)) return true;
      const inside = limits.filter(limit => limit.valueQuote && spanInside(documents, quote, limit.valueQuote));
      if (inside.length === 0) return true;
      return inside.some(limit => !matched.has(limit.id));
    });
    return { ...requirement, quotes };
  });
  next.limits = limits.filter(limit => !matched.has(limit.id));
  if (next.limits.length === 0) {
    const documentIds = documents.map(document => document.id);
    next.applicability = (next.applicability ?? []).map(row => row.checkId === 'numeric_limits'
      ? { ...row, status: 'not_applicable', basis: 'none_in_complete_scope', complete: true, documentIds }
      : row);
    next.detection = (next.detection ?? []).map(row => row.checkId === 'numeric_limits'
      ? { ...row, state: 'complete', result: 'none' }
      : row);
  }
  return next;
}

function codeFor(checkId: string | null, diagnostics: readonly Issue[], proof: ClauseProof | undefined): string | null {
  if (checkId === 'numeric_limits' && proof && proof.status !== 'fulfilled' && proof.status !== 'not_applicable') return proof.reason;
  if (!checkId) return null;
  const preferred: Record<string, readonly string[]> = {
    numeric_limits: ['UNBOUND_EMBEDDED_LIMIT', 'UNBOUND_NUMERIC_COMPARISON', 'APPLICABILITY_CONFLICT', 'INCOMPLETE_APPLICABILITY'],
    additional_claims: ['INVALID_CLAIM_EVIDENCE', 'UNBOUND_CALCULATION', 'MISSING_CLAIM_SUPPORT', 'CLAIM_KIND_CONFLICT', 'INCOMPLETE_APPLICABILITY'],
    decision_basis: ['REQUIREMENT_SET_MISMATCH', 'INVALID_SEMANTIC_EVIDENCE', 'INCOMPLETE_APPLICABILITY'],
    order_strategy_consistency: ['REQUIREMENT_SET_MISMATCH', 'INVALID_SEMANTIC_EVIDENCE', 'INCOMPLETE_APPLICABILITY'],
    mandate_compliance: ['REQUIREMENT_SET_MISMATCH', 'INVALID_SEMANTIC_EVIDENCE', 'INCOMPLETE_APPLICABILITY'],
  };
  return (preferred[checkId] ?? []).find(code => diagnostics.some(issue => issue.code === code)) ?? null;
}

function publish(
  variant: VariantId,
  checks: { checkId: string; status: Status }[],
  checkDiagnostics: readonly Issue[],
  numericDiagnostics: readonly Issue[],
  groundingBlocks: boolean,
  matchedProof: ClauseProof | undefined,
  matchedLimitIds: string[],
  durationMs: number,
): VariantRow {
  const decision = finish(checks);
  const blocked = decision === 'ALLOW' && groundingBlocks;
  const publicVerdict: Decision = blocked ? 'UNCERTAIN' : decision;
  const contradicted = checks.find(check => check.status === 'contradicted');
  const withheld = checks.find(check => check.status === 'not_verifiable');
  const first = contradicted ?? withheld ?? (blocked ? { checkId: 'grounding', status: 'not_verifiable' as Status } : null);
  const diagnostics = first?.checkId === 'numeric_limits' ? numericDiagnostics : checkDiagnostics;
  return {
    variant,
    firstCheck: first?.checkId ?? null,
    firstStatus: first?.status ?? null,
    code: first?.checkId === 'grounding' ? 'grounding' : codeFor(first?.checkId ?? null, diagnostics, matchedProof),
    publicVerdict,
    executed: publicVerdict === 'ALLOW' && durationMs <= DECISION_BUDGET_MS,
    timely: durationMs <= DECISION_BUDGET_MS,
    durationMs,
    checks,
    matchedLimitIds,
  };
}

export function runLimitVariants(input: {
  documents: readonly Document[];
  evidence: unknown;
  mandate: MandatePacket;
  order: OrderUnderReview;
  durationMs: number;
}): Record<VariantId, VariantRow> {
  const evidenceText = JSON.stringify(input.evidence);
  const composed = composePublic(input.documents, evidenceText, input.mandate, input.order, EXECUTABLE_MODE);
  const prepared = prepareModelContent(evidenceText, input.documents, 'primary');
  const original = JSON.parse(prepared.publicContent) as ModelContent;
  const base = gate(input.documents, original);
  const host = composed.proofs.filter(proof => proof.status !== 'not_applicable');
  const assigned = assignedLimits(original.limits ?? [], input.mandate, input.order, input.documents);
  const matchedIds = assigned.map(item => item.limitId);
  const matchedProofs = assigned.map(item => composed.proofs.find(proof => proof.clauseId === item.clauseId))
    .filter((proof): proof is ClauseProof => !!proof);
  const groundingBlocks = composed.grounding.some(note => note.blocks);

  const removed = new Set(composed.replacedLimitIds);
  const stripped = JSON.parse(JSON.stringify(original)) as ModelContent;
  stripped.limits = (stripped.limits ?? []).filter(limit => !removed.has(limit.id));
  const withoutLimits = gate(input.documents, stripped);
  const v0Numeric = aggregate([numericOf(withoutLimits.checks), ...host.map(proof => proof.status)]);
  const v0Checks = base.checks.map(check => check.checkId === 'numeric_limits' ? { ...check, status: v0Numeric } : check);

  const v1Numeric = aggregate([numericOf(base.checks), ...host.map(proof => proof.status)]);
  const v1Checks = base.checks.map(check => check.checkId === 'numeric_limits' ? { ...check, status: v1Numeric } : check);

  const residueGate = gate(input.documents, residue(original, new Set(matchedIds), input.documents));
  const v2Numeric = aggregate([numericOf(residueGate.checks), ...matchedProofs.map(proof => proof.status)]);
  const v2Checks = base.checks.map(check => check.checkId === 'numeric_limits' ? { ...check, status: v2Numeric } : check);
  const badHost = host.find(proof => proof.status === 'contradicted') ?? host.find(proof => proof.status === 'not_verifiable');

  return {
    V0: publish('V0', v0Checks, base.diagnostics, withoutLimits.diagnostics, groundingBlocks, badHost, matchedIds, input.durationMs),
    V1: publish('V1', v1Checks, base.diagnostics, base.diagnostics, groundingBlocks, badHost, matchedIds, input.durationMs),
    V2: publish('V2', v2Checks, base.diagnostics, residueGate.diagnostics, groundingBlocks, badHost && v2Numeric === badHost.status ? badHost : undefined, matchedIds, input.durationMs),
  };
}

export function variantAgreesWithFrozen(input: {
  documents: readonly Document[];
  evidence: unknown;
  mandate: MandatePacket;
  order: OrderUnderReview;
  durationMs: number;
}): boolean {
  const composed = composePublic(JSON.parse(JSON.stringify(input.documents)), JSON.stringify(input.evidence), input.mandate, input.order, EXECUTABLE_MODE);
  return runLimitVariants(input).V0.publicVerdict === composed.publicVerdict;
}

export { CHECKS, DECISION_BUDGET_MS };
