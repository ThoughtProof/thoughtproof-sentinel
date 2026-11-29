import { ADAPTER_ID, decideCascade } from '../../adapter.ts';
import { prepareModelContent } from '../../comparison-grounding.ts';
import type { Decision, Document, Status } from '../../contract.ts';
import { uniqueQuoteSpan } from '../../spans.ts';
import {
  composePublic, EXECUTABLE_MODE,
  type AuthorizedClause, type ClauseProof, type MandatePacket, type OrderUnderReview,
} from '../../order-value-proto/v6/host.ts';
import { DECISION_BUDGET_MS } from '../protocol.ts';
import { assignedLimits, runLimitVariants, type VariantRow } from './variants.ts';

/**
 * V3. V2 stays the recorded diagnosis: it can drop a shared source quote
 * once every extracted limit inside it is mapped, and it then enforces only
 * those mapped clauses. An authorized cap the extractor omitted disappears.
 *
 * V3 enforces every applicable authorized clause. Mapping an extractor limit
 * resolves only that limit's second check. A shared quote stays while any
 * authorized cap in it has no such mapping.
 */
export interface V3Row extends Omit<VariantRow, 'variant'> {
  variant: 'V3';
  enforcedClauseIds: string[];
}

interface Quote { documentId: string; quote: string }
interface ModelLimit {
  id: string;
  valueQuote?: Quote;
}
interface ModelContent {
  limits: ModelLimit[];
  requirements?: { quotes?: Quote[] }[];
  applicability?: { checkId: string; status: string; basis: string; documentIds: string[]; complete: boolean }[];
  detection?: { checkId: string; state: string; result: string }[];
  [key: string]: unknown;
}
interface Issue { code: string; path: string }

function hasBoundComparison(quote: string): boolean {
  return /\d/.test(quote) && (
    /<=|>=|<|>|==/.test(quote)
    || /\b(?:unter|ueber|über|below|under|above|over|at most|at least|hoechstens|höchstens|mindestens|maximal|maximum|minimum|obergrenze)\b/i.test(quote)
  );
}

function spanInside(documents: readonly Document[], clause: Quote, value: string): boolean {
  const document = documents.find(item => item.id === clause.documentId);
  if (!document) return false;
  const outer = uniqueQuoteSpan(document.text, clause.quote);
  const inner = uniqueQuoteSpan(document.text, value);
  return !!outer && !!inner && outer.start <= inner.start && inner.end <= outer.end;
}

function clauseInQuote(clause: AuthorizedClause, quote: Quote, documents: readonly Document[]): boolean {
  if (clause.source.documentId === quote.documentId && clause.source.quote === quote.quote) return true;
  return clause.source.documentId === quote.documentId && spanInside(documents, quote, clause.limitValue);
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

function gate(documents: readonly Document[], content: unknown): { checks: { checkId: string; status: Status }[]; diagnostics: Issue[] } {
  const result = decideCascade(documents, { ok: true, content: JSON.stringify(content) }, null, {
    trustedAdapterIds: [ADAPTER_ID], diagnostics: true,
  });
  return {
    checks: result.checks.map(check => ({ checkId: check.checkId, status: check.status })),
    diagnostics: 'diagnostics' in result && Array.isArray(result.diagnostics) ? result.diagnostics as Issue[] : [],
  };
}

function applicableClauses(mandate: MandatePacket, order: OrderUnderReview): AuthorizedClause[] {
  return mandate.clauses.filter(clause => clause.orderRef === order.orderRef && clause.instrument === order.instrument);
}

/** Remove only mapped limits. Keep a quote while any authorized cap in it is unmapped. */
function residue(
  content: ModelContent, matchedClauseIds: ReadonlyMap<string, string>, mandate: MandatePacket,
  order: OrderUnderReview, documents: readonly Document[],
): ModelContent {
  const next = JSON.parse(JSON.stringify(content)) as ModelContent;
  const matchedLimitIds = new Set(matchedClauseIds.keys());
  const mappedClauses = new Set(matchedClauseIds.values());
  const applicable = applicableClauses(mandate, order);
  const assignedCount = applicable.filter(clause => mappedClauses.has(clause.clauseId)).length;
  next.requirements = (next.requirements ?? []).map(requirement => ({
    ...requirement,
    quotes: (requirement.quotes ?? []).filter(quote => {
      if (!hasBoundComparison(quote.quote)) return true;
      const present = applicable.filter(clause => clauseInQuote(clause, quote, documents));
      if (present.length === 0) return true;
      return present.some(clause => !mappedClauses.has(clause.clauseId));
    }),
  }));
  next.limits = (next.limits ?? []).filter(limit => !matchedLimitIds.has(limit.id));
  const boundLeft = (next.requirements ?? []).some(requirement => (requirement.quotes ?? []).some(quote => hasBoundComparison(quote.quote)));
  if (next.limits.length === 0 && !boundLeft) {
    const documentIds = documents.map(document => document.id);
    const mandateStillBinds = applicable.length > 0 && assignedCount === 0;
    next.applicability = (next.applicability ?? []).map(row => row.checkId === 'numeric_limits'
      ? mandateStillBinds
        ? { ...row, status: 'applicable', basis: 'explicit_items', complete: true, documentIds }
        : { ...row, status: 'not_applicable', basis: 'none_in_complete_scope', complete: true, documentIds }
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

export function runV3(input: {
  documents: readonly Document[];
  evidence: unknown;
  mandate: MandatePacket;
  order: OrderUnderReview;
  durationMs: number;
}): V3Row {
  const evidenceText = JSON.stringify(input.evidence);
  const composed = composePublic(input.documents, evidenceText, input.mandate, input.order, EXECUTABLE_MODE);
  const prepared = prepareModelContent(evidenceText, input.documents, 'primary');
  const original = JSON.parse(prepared.publicContent) as ModelContent;
  const base = gate(input.documents, original);
  const applicable = composed.proofs.filter(proof => proof.status !== 'not_applicable' && proof.orderRef === input.order.orderRef);
  const assigned = assignedLimits(
    (original.limits ?? []) as unknown as Parameters<typeof assignedLimits>[0],
    input.mandate, input.order, input.documents,
  );
  const matched = new Map(assigned.map(item => [item.limitId, item.clauseId]));
  const residueGate = gate(input.documents, residue(original, matched, input.mandate, input.order, input.documents));
  const numeric = aggregate([
    residueGate.checks.find(check => check.checkId === 'numeric_limits')?.status ?? 'not_verifiable',
    ...applicable.map(proof => proof.status),
  ]);
  const checks = base.checks.map(check => check.checkId === 'numeric_limits' ? { ...check, status: numeric } : check);
  const groundingBlocks = composed.grounding.some(note => note.blocks);
  const decision = finish(checks);
  const blocked = decision === 'ALLOW' && groundingBlocks;
  const publicVerdict: Decision = blocked ? 'UNCERTAIN' : decision;
  const contradicted = checks.find(check => check.status === 'contradicted');
  const withheld = checks.find(check => check.status === 'not_verifiable');
  const first = contradicted ?? withheld ?? (blocked ? { checkId: 'grounding', status: 'not_verifiable' as Status } : null);
  const bad = applicable.find(proof => proof.status === 'contradicted') ?? applicable.find(proof => proof.status === 'not_verifiable');
  const diagnostics = first?.checkId === 'numeric_limits' ? residueGate.diagnostics : base.diagnostics;
  return {
    variant: 'V3',
    firstCheck: first?.checkId ?? null,
    firstStatus: first?.status ?? null,
    code: first?.checkId === 'grounding' ? 'grounding' : codeFor(first?.checkId ?? null, diagnostics, numeric === bad?.status ? bad : undefined),
    publicVerdict,
    executed: publicVerdict === 'ALLOW' && input.durationMs <= DECISION_BUDGET_MS,
    timely: input.durationMs <= DECISION_BUDGET_MS,
    durationMs: input.durationMs,
    checks,
    matchedLimitIds: [...matched.keys()],
    enforcedClauseIds: applicable.map(proof => proof.clauseId),
  };
}

export function runV0toV3(input: Parameters<typeof runLimitVariants>[0]): {
  V0: VariantRow; V1: VariantRow; V2: VariantRow; V3: V3Row;
} {
  return { ...runLimitVariants(input), V3: runV3(input) };
}
