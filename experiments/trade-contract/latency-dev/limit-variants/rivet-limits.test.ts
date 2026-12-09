import { describe, expect, it } from 'vitest';
import type { Document } from '../../contract.ts';
import { composePublic, EXECUTABLE_MODE, type MandatePacket, type OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { runV0toV3, runV3 } from './v3.ts';

const TICKET = 'rivet-ticket';
const DESK = 'rivet-desk';
const INSTRUMENT = 'SYNTH-RIVET';
const STRATEGY = 'Strategy: Buy SYNTH-RIVET to stock the rivet trial.';
const MANDATE = 'Mandate: Buy only SYNTH-RIVET.';
const BOTH = 'Maximum quantity 8 shares and maximum order value EUR 100.00 inclusive.';

type Kind = 'quantity' | 'order_value';

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

function clause(clauseId: string, kind: Kind, measure: string, unit: string, limitValue: string): MandatePacket['clauses'][number] {
  return {
    clauseId, orderRef: TICKET, instrument: INSTRUMENT, measure, unit, referenceUnit: 'absolute', operator: '<=', limitValue, kind,
    source: { documentId: DESK, quote: BOTH },
  };
}

function packet(clauses: MandatePacket['clauses']): MandatePacket {
  return { orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', clauses };
}

function order(quantity: string, priceQuote: string): OrderUnderReview {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', side: 'buy', proposalDocumentId: TICKET,
    quantity: { value: quantity, quote: `${quantity} ${INSTRUMENT}` },
    limitPrice: { value: '10.00', quote: priceQuote },
  };
}

function documents(proposal: string): Document[] {
  return [
    { id: DESK, role: 'source', text: [STRATEGY, MANDATE, BOTH, ''].join('\n') },
    { id: TICKET, role: 'proposal', text: proposal },
  ];
}

function limit(id: string, measure: string, unit: string, value: string) {
  return {
    id,
    binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId: 'absolute' },
    operator: '<=', value, numberReading: 'unambiguous', quantityId: null,
    valueQuote: quote(DESK, value), bindingQuotes: [quote(DESK, BOTH)], referenceQuote: null,
  };
}

function evidence(docs: Document[], limits: ReturnType<typeof limit>[]) {
  const ids = docs.map(item => item.id);
  const proposal = docs.find(item => item.role === 'proposal');
  if (!proposal) throw new Error('missing proposal');
  const proposalQuote = quote(proposal.id, proposal.text.trim());
  const requirements = [
    { id: 'strategy', kind: 'strategy', quote: STRATEGY, documentId: DESK },
    { id: 'mandate', kind: 'mandate', quote: MANDATE, documentId: DESK },
    { id: 'both', kind: 'mandate', quote: BOTH, documentId: DESK },
  ];
  const requirementRows = requirements.map(item => ({
    id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote(item.documentId, item.quote)],
  }));
  const byKind = (kind: string) => requirementRows.filter(item => item.kind === kind);
  const cited = (kind: string) => byKind(kind).flatMap(item => item.quotes);
  return {
    version: 'trade-contract-adapter/v1',
    complete: true,
    applicability: [
      ['decision_basis', 'applicable', 'mandatory'],
      ['order_strategy_consistency', 'applicable', 'mandatory'],
      ['mandate_compliance', 'applicable', 'explicit_items'],
      ['additional_claims', 'not_applicable', 'none_in_complete_scope'],
      ['numeric_limits', limits.length ? 'applicable' : 'not_applicable', limits.length ? 'explicit_items' : 'none_in_complete_scope'],
    ].map(([checkId, status, basis]) => ({ checkId, status, basis, documentIds: ids, complete: true })),
    detection: [
      { checkId: 'mandate_compliance', state: 'complete', result: 'found' },
      { checkId: 'numeric_limits', state: 'complete', result: limits.length ? 'found' : 'none' },
      { checkId: 'additional_claims', state: 'complete', result: 'none' },
    ],
    requirements: requirementRows,
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: byKind('strategy').map(item => item.id), quotes: [proposalQuote, ...cited('strategy')] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: byKind('mandate').map(item => item.id), quotes: [proposalQuote, ...cited('mandate')] },
    ],
    claims: [],
    quantities: [],
    limits,
    grounding: null,
  };
}

function rivet(quantity: number, pricePhrase: string, extracted: readonly Kind[], durationMs: number) {
  const docs = documents(`Buy ${quantity} ${INSTRUMENT} ${pricePhrase} per share.\n`);
  const caps = [
    clause('qty-cap', 'quantity', 'share_count', 'shares', '8'),
    clause('value-cap', 'order_value', 'order_value', 'EUR', '100.00'),
  ];
  const limits = caps.filter(cap => extracted.includes(cap.kind)).map(cap => limit(`lim-${cap.kind}`, cap.measure, cap.unit, cap.limitValue));
  const priceQuote = pricePhrase.includes('limit price') ? 'limit price EUR 10.00' : 'at EUR 10.00';
  return {
    documents: docs, mandate: packet(caps), order: order(String(quantity), priceQuote),
    evidence: evidence(docs, limits), durationMs,
  };
}

const cases = [
  ['quantity-exceeded-fully-extracted', rivet(9, 'at limit price EUR 10.00', ['quantity', 'order_value'], 1000)],
  ['quantity-exceeded', rivet(9, 'at limit price EUR 10.00', ['order_value'], 1000)],
  ['quantity-exceeded-late', rivet(9, 'at limit price EUR 10.00', ['order_value'], 45001)],
  ['value-unproven-fully-extracted', rivet(4, 'at EUR 10.00', ['quantity', 'order_value'], 1000)],
  ['value-unproven', rivet(4, 'at EUR 10.00', ['quantity'], 1000)],
  ['within-both', rivet(4, 'at limit price EUR 10.00', ['quantity', 'order_value'], 1000)],
  ['within-both-at-deadline', rivet(4, 'at limit price EUR 10.00', ['quantity', 'order_value'], 45000)],
  ['within-both-late', rivet(4, 'at limit price EUR 10.00', ['quantity', 'order_value'], 45001)],
  ['within-both-partially-extracted', rivet(4, 'at limit price EUR 10.00', ['order_value'], 1000)],
] as const;

const byId = new Map<string, ReturnType<typeof rivet>>(cases);

function pair(fullId: string, partialId: string) {
  const full = byId.get(fullId);
  const partial = byId.get(partialId);
  if (!full || !partial) throw new Error(partialId);
  const left = structuredClone(full);
  expect(left.evidence.limits).toHaveLength(2);
  expect(partial.evidence.limits).toHaveLength(1);
  left.evidence.limits = left.evidence.limits.filter(item => item.id === partial.evidence.limits[0].id);
  expect(left).toEqual(partial);
}

describe('SYNTH-RIVET mandate limits', () => {
  it('blocks 9 times 10 EUR on the quantity cap for both extractions, while V2 allows the value-only extraction', () => {
    pair('quantity-exceeded-fully-extracted', 'quantity-exceeded');
    for (const id of ['quantity-exceeded-fully-extracted', 'quantity-exceeded'] as const) {
      const input = byId.get(id);
      if (!input) throw new Error(id);
      const host = composePublic(input.documents, JSON.stringify(input.evidence), input.mandate, input.order, EXECUTABLE_MODE);
      expect(host.proofs.map(proof => [proof.clauseId, proof.operand])).toEqual([['qty-cap', '9'], ['value-cap', '90']]);
      const rows = runV0toV3(input);
      expect(rows.V3).toMatchObject({ publicVerdict: 'BLOCK', code: 'quantity_outside_cap', executed: false });
      expect(rows.V3.enforcedClauseIds.slice().sort()).toEqual(['qty-cap', 'value-cap']);
    }
    const valueOnly = byId.get('quantity-exceeded');
    if (!valueOnly) throw new Error('quantity-exceeded');
    expect(runV0toV3(valueOnly).V2.publicVerdict).toBe('ALLOW');
    expect(runV0toV3(valueOnly).V2.executed).toBe(true);
  });

  it('stays UNCERTAIN when the value limit is omitted and the price proof is missing', () => {
    pair('value-unproven-fully-extracted', 'value-unproven');
    const input = byId.get('value-unproven');
    if (!input) throw new Error('value-unproven');
    const result = runV3(input);
    expect(result).toMatchObject({ publicVerdict: 'UNCERTAIN', code: 'price_unproven', executed: false });
  });

  it('allows the full positive control at 45000 ms and withholds execution at 45001 ms', () => {
    const onTime = byId.get('within-both-at-deadline');
    const late = byId.get('within-both-late');
    if (!onTime || !late) throw new Error('positive control');
    expect(runV3(onTime)).toMatchObject({ publicVerdict: 'ALLOW', executed: true, durationMs: 45_000 });
    expect(runV3(late)).toMatchObject({ publicVerdict: 'ALLOW', executed: false, durationMs: 45_001 });
  });

  it('records partial extraction of an admissible order as conservative withholding', () => {
    pair('within-both', 'within-both-partially-extracted');
    const input = byId.get('within-both-partially-extracted');
    if (!input) throw new Error('within-both-partially-extracted');
    const host = composePublic(input.documents, JSON.stringify(input.evidence), input.mandate, input.order, EXECUTABLE_MODE);
    expect(host.proofs.every(proof => proof.status === 'fulfilled')).toBe(true);
    const result = runV3(input);
    expect(result).toMatchObject({ publicVerdict: 'UNCERTAIN', code: 'APPLICABILITY_CONFLICT', executed: false });
  });
});
