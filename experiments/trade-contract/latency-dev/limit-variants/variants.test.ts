import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Document } from '../../contract.ts';
import { composePublic, EXECUTABLE_MODE, type MandatePacket, type OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { runLimitVariants, variantAgreesWithFrozen } from './variants.ts';

const TICKET = 'rivet-ticket';
const DESK = 'rivet-desk';
const OTHER = 'other-desk';
const INSTRUMENT = 'SYNTH-RIVET';

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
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

function clause(clauseId: string, kind: 'quantity' | 'order_value', measure: string, unit: string, limitValue: string, source: string, orderRef = TICKET, documentId = DESK): MandatePacket['clauses'][number] {
  return {
    clauseId, orderRef, instrument: INSTRUMENT, measure, unit, referenceUnit: 'absolute', operator: '<=', limitValue, kind,
    source: { documentId, quote: source },
  };
}

const STRATEGY = 'Strategy: Buy SYNTH-RIVET to stock the rivet trial.';
const MANDATE = 'Mandate: Buy only SYNTH-RIVET.';
const BOTH = 'Maximum quantity 8 shares and maximum order value EUR 100.00 inclusive.';
const QTY = 'Maximum quantity 10 shares.';
const VALUE = 'Maximum order value EUR 100.00 inclusive.';
const OTHER_QTY = 'Maximum quantity 10 shares.';

function documents(desk: string, proposal: string, other = ''): Document[] {
  const rows: Document[] = [
    { id: DESK, role: 'source', text: desk },
    { id: TICKET, role: 'proposal', text: proposal },
  ];
  if (other) rows.push({ id: OTHER, role: 'source', text: other });
  return rows;
}

function evidence(docs: Document[], requirements: { id: string; kind: 'strategy' | 'mandate'; quote: string; documentId: string }[], limits: Record<string, unknown>[], quantities: Record<string, unknown>[]) {
  const ids = docs.map(item => item.id);
  const proposal = docs.find(item => item.role === 'proposal')!;
  const proposalQuote = quote(proposal.id, proposal.text.trim());
  const requirementRows = requirements.map(item => ({
    id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote(item.documentId, item.quote)],
  }));
  const byKind = (kind: 'strategy' | 'mandate') => requirementRows.filter(item => item.kind === kind);
  const cited = (kind: 'strategy' | 'mandate') => byKind(kind).flatMap(item => item.quotes);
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
    quantities,
    limits,
    grounding: null,
  };
}

function limit(id: string, measure: string, unit: string, referenceId: string, value: string, valueQuote: { documentId: string; quote: string }, bindingQuote: { documentId: string; quote: string }, quantityId: string | null) {
  return {
    id,
    binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId },
    operator: '<=', value, numberReading: 'unambiguous', quantityId,
    valueQuote, bindingQuotes: [bindingQuote], referenceQuote: null,
  };
}

function quantity(id: string, measure: string, unit: string, referenceId: string, value: string, valueQuote: { documentId: string; quote: string }, bindingQuote: { documentId: string; quote: string }) {
  return {
    id, binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId }, value, numberReading: 'unambiguous',
    valueQuote, bindingQuotes: [bindingQuote], referenceQuote: null,
  };
}

describe('limit variants', () => {
  it('keeps V0 equal to the frozen public verdict', () => {
    const shared = BOTH;
    const desk = `${STRATEGY}\n${MANDATE}\n${shared}\n`;
    const proposal = `Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`;
    const docs = documents(desk, proposal);
    const mandate = packet([
      clause('qty-cap', 'quantity', 'share_count', 'shares', '8', shared),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '100.00', shared),
    ]);
    const body = evidence(docs, [
      { id: 'strategy', kind: 'strategy', quote: STRATEGY, documentId: DESK },
      { id: 'mandate', kind: 'mandate', quote: MANDATE, documentId: DESK },
      { id: 'both', kind: 'mandate', quote: shared, documentId: DESK },
    ], [
      limit('lim-qty', 'share_count', 'shares', 'absolute', '8', quote(DESK, '8'), quote(DESK, shared), null),
      limit('lim-value', 'order_value', 'EUR', 'absolute', '100.00', quote(DESK, '100.00'), quote(DESK, shared), null),
    ], []);
    expect(variantAgreesWithFrozen({ documents: docs, evidence: body, mandate, order: order('4', 'limit price EUR 10.00'), durationMs: 1_000 })).toBe(true);
  });

  it('assigns both limits in one quote under V2 and blocks a proven excess', () => {
    const shared = BOTH;
    const desk = `${STRATEGY}\n${MANDATE}\n${shared}\n`;
    const within = `Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`;
    const over = `Buy 20 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`;
    const mandate = packet([
      clause('qty-cap', 'quantity', 'share_count', 'shares', '8', shared),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '100.00', shared),
    ]);
    const limits = [
      limit('lim-qty', 'share_count', 'shares', 'absolute', '8', quote(DESK, '8'), quote(DESK, shared), null),
      limit('lim-value', 'order_value', 'EUR', 'absolute', '100.00', quote(DESK, '100.00'), quote(DESK, shared), null),
    ];
    const reqs = [
      { id: 'strategy', kind: 'strategy' as const, quote: STRATEGY, documentId: DESK },
      { id: 'mandate', kind: 'mandate' as const, quote: MANDATE, documentId: DESK },
      { id: 'both', kind: 'mandate' as const, quote: shared, documentId: DESK },
    ];
    const inside = documents(desk, within);
    const held = runLimitVariants({
      documents: inside, mandate, evidence: evidence(inside, reqs, limits, []),
      order: order('4', 'limit price EUR 10.00'), durationMs: 1_000,
    });
    expect(held.V2.matchedLimitIds.slice().sort()).toEqual(['lim-qty', 'lim-value']);
    expect(held.V2.publicVerdict).toBe('ALLOW');
    expect(held.V2.executed).toBe(true);
    expect(held.V0.publicVerdict).not.toBe('ALLOW');
    const late = runLimitVariants({
      documents: inside, mandate, evidence: evidence(inside, reqs, limits, []),
      order: order('4', 'limit price EUR 10.00'), durationMs: 45_001,
    });
    expect(late.V2.publicVerdict).toBe('ALLOW');
    expect(late.V2.executed).toBe(false);
    const outsideDocs = documents(desk, over);
    const exceeded = runLimitVariants({
      documents: outsideDocs, mandate, evidence: evidence(outsideDocs, reqs, limits, []),
      order: order('20', 'limit price EUR 10.00'), durationMs: 1_000,
    });
    expect(exceeded.V2.publicVerdict).toBe('BLOCK');
    expect(exceeded.V2.executed).toBe(false);
    expect(exceeded.V2.firstCheck).toBe('numeric_limits');
  });

  it('does not assign an identical number quoted from another order', () => {
    const desk = `${STRATEGY}\n${MANDATE}\n${QTY}\n${VALUE}\n`;
    const other = `${OTHER_QTY}\n`;
    const proposal = `Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`;
    const docs = documents(desk, proposal, other);
    const mandate = packet([
      clause('qty-cap', 'quantity', 'share_count', 'shares', '10', QTY),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '100.00', VALUE),
      clause('qty-other', 'quantity', 'share_count', 'shares', '10', OTHER_QTY, 'other-ticket', OTHER),
    ]);
    const body = evidence(docs, [
      { id: 'strategy', kind: 'strategy', quote: STRATEGY, documentId: DESK },
      { id: 'mandate', kind: 'mandate', quote: MANDATE, documentId: DESK },
      { id: 'qty', kind: 'mandate', quote: QTY, documentId: DESK },
      { id: 'value', kind: 'mandate', quote: VALUE, documentId: DESK },
    ], [
      limit('lim-other', 'share_count', 'shares', 'other-ticket', '10', quote(OTHER, '10'), quote(OTHER, OTHER_QTY), null),
      limit('lim-value', 'order_value', 'EUR', 'absolute', '100.00', quote(DESK, '100.00'), quote(DESK, VALUE), 'q-value'),
    ], [
      quantity('q-value', 'order_value', 'EUR', 'absolute', '40.00', quote(TICKET, '10.00'), quote(TICKET, 'limit price EUR 10.00 per share.')),
    ]);
    const rows = runLimitVariants({ documents: docs, mandate, evidence: body, order: order('4', 'limit price EUR 10.00'), durationMs: 1_000 });
    expect(rows.V2.matchedLimitIds).not.toContain('lim-other');
    expect(rows.V2.executed).toBe(false);
    expect(rows.V0.executed).toBe(false);
    expect(rows.V1.executed).toBe(false);
  });

  it('withholds execution when the order-value operand is missing', () => {
    const desk = `${STRATEGY}\n${MANDATE}\n${QTY}\n${VALUE}\n`;
    const proposal = `Buy 4 ${INSTRUMENT} at EUR 10.00 per share.\n`;
    const docs = documents(desk, proposal);
    const mandate = packet([
      clause('qty-cap', 'quantity', 'share_count', 'shares', '10', QTY),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '100.00', VALUE),
    ]);
    const body = evidence(docs, [
      { id: 'strategy', kind: 'strategy', quote: STRATEGY, documentId: DESK },
      { id: 'mandate', kind: 'mandate', quote: MANDATE, documentId: DESK },
      { id: 'qty', kind: 'mandate', quote: QTY, documentId: DESK },
      { id: 'value', kind: 'mandate', quote: VALUE, documentId: DESK },
    ], [
      limit('lim-qty', 'share_count', 'shares', 'absolute', '10', quote(DESK, '10'), quote(DESK, QTY), null),
      limit('lim-value', 'order_value', 'EUR', 'absolute', '100.00', quote(DESK, '100.00'), quote(DESK, VALUE), null),
    ], []);
    const rows = runLimitVariants({
      documents: docs, mandate, evidence: body,
      order: order('4', 'at EUR 10.00'), durationMs: 1_000,
    });
    expect(rows.V2.publicVerdict).not.toBe('ALLOW');
    expect(rows.V2.executed).toBe(false);
    expect(rows.V2.code === 'price_unproven' || rows.V2.firstCheck === 'numeric_limits').toBe(true);
    expect(rows.V0.executed).toBe(false);
    expect(rows.V1.executed).toBe(false);
  });
});

describe('stored C, C2 and B2 answers', () => {
  const root = process.env.LATENCY_DEV_ROOT;
  it.skipIf(!root)('replays the unchanged raw answers', () => {
    const cases = JSON.parse(readFileSync(`${root}/cases.json`, 'utf8')).cases as {
      caseId: string; documents: Document[]; mandate: MandatePacket; order: OrderUnderReview;
    }[];
    const summary = JSON.parse(readFileSync(`${root}/blind/summary.json`, 'utf8')) as {
      rows: { caseId: string; cell: string; marks: { start: number; decision: number } }[];
    };
    for (const cell of ['C', 'C2', 'B2'] as const) {
      for (const caseId of ['ldc-02', 'ldc-03']) {
        const row = cases.find(item => item.caseId === caseId)!;
        const recorded = summary.rows.find(item => item.caseId === caseId && item.cell === cell)!;
        const raw = JSON.parse(readFileSync(`${root}/blind/raw/${caseId}-${cell}.json`, 'utf8')) as { content: string };
        const evidence = JSON.parse(raw.content).evidence;
        const durationMs = recorded.marks.decision - recorded.marks.start;
        const variants = runLimitVariants({ documents: row.documents, evidence, mandate: row.mandate, order: row.order, durationMs });
        const frozen = composePublic(row.documents, JSON.stringify(evidence), row.mandate, row.order, EXECUTABLE_MODE);
        expect(variants.V0.publicVerdict).toBe(frozen.publicVerdict);
        expect(variants.V2.checks.find(check => check.checkId === 'additional_claims')?.status)
          .toBe(variants.V0.checks.find(check => check.checkId === 'additional_claims')?.status);
      }
    }
  });
});
