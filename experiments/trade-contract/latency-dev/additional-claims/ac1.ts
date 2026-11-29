import { ADAPTER_ID, decideCascade } from '../../adapter.ts';
import { prepareModelContent } from '../../comparison-grounding.ts';
import type { Decision, Document, Status } from '../../contract.ts';
import { compareDecimal } from '../../decimal.ts';
import { composePublic, EXECUTABLE_MODE, type MandatePacket, type OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { multiplyDecimal } from '../../order-value-proto/v6/decimal-mul.ts';
import { DECISION_BUDGET_MS } from '../protocol.ts';

export interface Span {
  start: number;
  end: number;
}

export type MapReason = 'no_evidence' | 'not_in_proposal' | 'ambiguous_location' | 'evidence_mismatch' | 'calculation_mismatch';

/** One forward scan. Offsets are UTF-16 indexes of the original string. No case folding and no regex. */
export function exactSpans(text: string, quote: string): Span[] {
  if (quote.length === 0 || quote.length > text.length) return [];
  const found: Span[] = [];
  let from = 0;
  while (from <= text.length - quote.length) {
    const at = text.indexOf(quote, from);
    if (at < 0) break;
    found.push({ start: at, end: at + quote.length });
    if (found.length > 1) return found;
    from = at + 1;
  }
  return found;
}

export function mapClaimToProposal(proposalText: string, claimQuote: string, evidenceQuotes: readonly string[]):
  | { ok: true; start: number; end: number }
  | { ok: false; reason: Exclude<MapReason, 'calculation_mismatch'> } {
  if (evidenceQuotes.length === 0 || evidenceQuotes.every(quote => quote.length === 0)) return { ok: false, reason: 'no_evidence' };
  const spans = exactSpans(proposalText, claimQuote);
  if (spans.length === 0) return { ok: false, reason: 'not_in_proposal' };
  if (spans.length > 1) return { ok: false, reason: 'ambiguous_location' };
  const supports = evidenceQuotes.some(quote => {
    const evidenceSpans = exactSpans(proposalText, quote);
    return evidenceSpans.length === 1
      && evidenceSpans[0].start >= spans[0].start
      && evidenceSpans[0].end <= spans[0].end;
  });
  if (!supports) return { ok: false, reason: 'evidence_mismatch' };
  return { ok: true, start: spans[0].start, end: spans[0].end };
}

function supportedCalculation(calculation: NonNullable<ClaimInput['calculation']>): boolean {
  if ((calculation.operation !== 'add' && calculation.operation !== 'multiply')
    || calculation.left === undefined || calculation.right === undefined || calculation.result === undefined) return false;
  return calculationMatches(calculation.left, calculation.right, calculation.operation, calculation.result);
}

export function calculationMatches(left: string, right: string, operation: 'add' | 'multiply', result: string): boolean {
  const expected = operation === 'multiply' ? multiplyDecimal(left, right) : addDecimal(left, right);
  return expected !== null && compareDecimal(expected, result) === 0;
}

function addDecimal(left: string, right: string): string | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(left) || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(right)) return null;
  const scale = Math.max(fractionLength(left), fractionLength(right));
  const digits = (toScaled(left, scale) + toScaled(right, scale)).toString().padStart(scale + 1, '0');
  const head = digits.slice(0, digits.length - scale).replace(/^0+(?=\d)/, '');
  const fraction = scale === 0 ? '' : digits.slice(-scale).replace(/0+$/, '');
  return fraction.length === 0 ? head : `${head}.${fraction}`;
}

function fractionLength(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}

function toScaled(value: string, scale: number): bigint {
  const [head, fraction = ''] = value.split('.');
  return BigInt(head + fraction.padEnd(scale, '0'));
}

interface ClaimInput {
  kind?: string;
  claimQuote?: { quote?: string };
  supportingQuotes?: { quote?: string }[];
  calculation?: { left?: string; right?: string; operation?: string; result?: string; leftId?: string; rightId?: string; resultId?: string } | null;
}

export function additionalClaimsStatus(proposalText: string, claims: readonly ClaimInput[]): { status: Status; reason: MapReason | null } {
  if (claims.length === 0) return { status: 'not_applicable', reason: null };
  let reason: MapReason | null = null;
  for (const claim of claims) {
    const evidence = (claim.supportingQuotes ?? []).map(item => item.quote ?? '').filter(quote => quote.length > 0);
    const mapped = mapClaimToProposal(proposalText, claim.claimQuote?.quote ?? '', evidence);
    if (!mapped.ok) return { status: 'not_verifiable', reason: mapped.reason };
    if (claim.calculation && !supportedCalculation(claim.calculation)) reason = 'calculation_mismatch';
  }
  return reason ? { status: 'not_verifiable', reason } : { status: 'fulfilled', reason: null };
}

export interface ArmReport {
  publicVerdict: Decision | null;
  executed: boolean;
  firstCheck: string | null;
  code: string | null;
  additionalClaims: Status | null;
}

function finish(checks: { status: Status }[]): Decision {
  if (checks.some(check => check.status === 'contradicted')) return 'BLOCK';
  if (checks.some(check => check.status === 'not_verifiable')) return 'UNCERTAIN';
  return 'ALLOW';
}

function firstOf(checks: { checkId: string; status: Status }[], blocked: boolean): { checkId: string; status: Status } | null {
  return checks.find(check => check.status === 'contradicted')
    ?? checks.find(check => check.status === 'not_verifiable')
    ?? (blocked ? { checkId: 'grounding', status: 'not_verifiable' } : null);
}

function report(verdict: Decision | null, checks: { checkId: string; status: Status }[], blocked: boolean, code: string | null, durationMs: number): ArmReport {
  const publicVerdict = verdict === 'ALLOW' && blocked ? 'UNCERTAIN' : verdict;
  const first = publicVerdict === null ? null : firstOf(checks, blocked && verdict === 'ALLOW');
  return {
    publicVerdict,
    executed: publicVerdict === 'ALLOW' && durationMs <= DECISION_BUDGET_MS,
    firstCheck: first?.checkId ?? null,
    code,
    additionalClaims: checks.find(check => check.checkId === 'additional_claims')?.status ?? null,
  };
}

const ERRORS = new Set(['timeout', 'protocol_error', 'http_error', '401', '429', '500', '5xx']);

function gateEvidence(evidence: { claims?: ClaimInput[] } & Record<string, unknown>): typeof evidence {
  const clone = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
  for (const claim of clone.claims ?? []) {
    if (claim.calculation && (claim.calculation.left !== undefined || claim.calculation.operation === 'multiply')) {
      claim.calculation = null;
      claim.kind = 'source_fact';
    }
  }
  return clone;
}

export function runAc1(input: {
  documents: readonly Document[];
  evidence: { claims?: ClaimInput[] } & Record<string, unknown>;
  mandate: MandatePacket;
  order: OrderUnderReview;
  durationMs: number;
  error?: string | null;
}): { frozen: ArmReport; ac1: ArmReport } {
  if (input.error && (ERRORS.has(input.error) || input.error.startsWith('5') || input.error === '401' || input.error === '429')) {
    const refused: ArmReport = { publicVerdict: null, executed: false, firstCheck: null, code: input.error, additionalClaims: null };
    return { frozen: refused, ac1: refused };
  }
  const proposal = input.documents.find(document => document.role === 'proposal');
  const evidenceText = JSON.stringify(gateEvidence(input.evidence));
  const composed = composePublic(input.documents, evidenceText, input.mandate, input.order, EXECUTABLE_MODE);
  const prepared = prepareModelContent(evidenceText, input.documents, 'primary');
  const frozenGate = decideCascade(input.documents, { ok: true, content: prepared.publicContent }, null, {
    trustedAdapterIds: [ADAPTER_ID], diagnostics: true,
  });
  const checks = frozenGate.checks.map(check => ({ checkId: check.checkId, status: check.status }));
  const blocked = composed.grounding.some(note => note.blocks);
  const frozenVerdict = finish(checks);
  const frozen = report(frozenVerdict, checks, blocked, null, input.durationMs);
  if (!proposal || input.documents.filter(document => document.role === 'proposal').length !== 1) {
    const uncertain = checks.map(check => check.checkId === 'additional_claims' ? { ...check, status: 'not_verifiable' as Status } : check);
    return { frozen, ac1: report('UNCERTAIN', uncertain, false, 'ambiguous_location', input.durationMs) };
  }
  const claims = additionalClaimsStatus(proposal.text, input.evidence.claims ?? []);
  const replaced = checks.map(check => check.checkId === 'additional_claims' ? { ...check, status: claims.status } : check);
  const ac1Verdict = finish(replaced);
  const ac1 = report(ac1Verdict, replaced, blocked, null, input.durationMs);
  if (ac1.firstCheck === 'additional_claims') ac1.code = claims.reason;
  return { frozen, ac1 };
}
