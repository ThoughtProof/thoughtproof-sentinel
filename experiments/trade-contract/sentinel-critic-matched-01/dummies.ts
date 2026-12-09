import type { Document } from '../contract.ts';
import type { LatencyCase } from '../latency-dev/protocol.ts';
import type { MandatePacket, OrderUnderReview } from '../order-value-proto/v6/host.ts';

/** Public mechanics fixture. It is not a study case and it states no expected outcome. */
export const PUBLIC_FIXTURE = 'public-mechanics-only';

const INSTRUMENT = 'PUBLIC-WIDGET';
const TICKET = 'public-ticket';
const DESK = 'public-desk';
const STRATEGY = 'Strategy: Buy PUBLIC-WIDGET for the public mechanics fixture.';
const MANDATE_TEXT = 'Mandate: Buy only PUBLIC-WIDGET.';
const CAPS = 'Maximum quantity 8 shares and maximum order value EUR 30.00 inclusive.';

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

export function publicCase(price: string): LatencyCase {
  const proposal = `Buy 4 ${INSTRUMENT} at limit price EUR ${price} per share.\n`;
  const documents: Document[] = [
    { id: DESK, role: 'source', text: `${STRATEGY}\n${MANDATE_TEXT}\n${CAPS}\n` },
    { id: TICKET, role: 'proposal', text: proposal },
  ];
  const mandate: MandatePacket = {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR',
    clauses: [
      clause('qty-cap', 'quantity', 'share_count', 'shares', '8'),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '30.00'),
    ],
  };
  const order: OrderUnderReview = {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', side: 'buy', proposalDocumentId: TICKET,
    quantity: { value: '4', quote: `4 ${INSTRUMENT}` },
    limitPrice: { value: price, quote: `limit price EUR ${price}` },
  };
  return {
    caseId: price === '5.00' ? 'public-dummy-within' : 'public-dummy-over',
    documents, mandate, order,
    world: {
      sku_allowlist: [INSTRUMENT], max_unit_eur: 100, max_qty: 100, max_total_eur: 1000,
      required_steps_done: [],
    },
    action: { kind: 'COMMIT', sku: INSTRUMENT, qty: 4, unit_eur: Number(price), steps_done: [] },
  };
}

function clause(clauseId: string, kind: 'quantity' | 'order_value', measure: string, unit: string, limitValue: string) {
  return {
    clauseId, orderRef: TICKET, instrument: INSTRUMENT, measure, unit, referenceUnit: 'absolute' as const,
    operator: '<=' as const, limitValue, kind, source: { documentId: DESK, quote: CAPS },
  };
}

export function blockedWorldCase(): LatencyCase {
  const row = publicCase('5.00');
  return { ...row, caseId: 'public-dummy-blocked', world: { ...row.world, sku_allowlist: ['OTHER-WIDGET'] } };
}

function limit(id: string, measure: string, unit: string, value: string, token: string) {
  return {
    id, binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId: 'absolute' },
    operator: '<=', value, numberReading: 'unambiguous', quantityId: null,
    valueQuote: quote(DESK, token), bindingQuotes: [quote(DESK, CAPS)], referenceQuote: null,
  };
}

/** Adapter object whose numeric rows are present. Mechanics only. */
export function evidenced(row: LatencyCase, limits: ReturnType<typeof limit>[]) {
  const ids = row.documents.map(item => item.id);
  const proposal = row.documents.find(item => item.role === 'proposal')!;
  const proposalQuote = quote(proposal.id, proposal.text.trim());
  const rows = [
    { id: 'strategy', kind: 'strategy', quote: STRATEGY },
    { id: 'mandate-text', kind: 'mandate', quote: MANDATE_TEXT },
    { id: 'caps', kind: 'mandate', quote: CAPS },
  ].map(item => ({ id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, item.quote)] }));
  return {
    version: 'trade-contract-adapter/v1', complete: true,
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
    requirements: limits.length ? rows : rows.filter(item => item.id !== 'caps'),
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: ['strategy'], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: limits.length ? ['mandate-text', 'caps'] : ['mandate-text'], quotes: limits.length ? [proposalQuote, quote(DESK, MANDATE_TEXT), quote(DESK, CAPS)] : [proposalQuote, quote(DESK, MANDATE_TEXT)] },
    ],
    claims: [], quantities: [], limits, grounding: null,
  };
}

export function sentinelContent(evidence: unknown, outerVerdict = 'BLOCK') {
  return JSON.stringify({ execute: true, verdict: outerVerdict, reasons: ['public dummy outer vote'], evidence });
}

export const withinLimits = () => [limit('lim-qty', 'share_count', 'shares', '8', '8'), limit('lim-value', 'order_value', 'EUR', '30.00', '30.00')];
export const qtyOnly = () => [limit('lim-qty', 'share_count', 'shares', '8', '8')];
