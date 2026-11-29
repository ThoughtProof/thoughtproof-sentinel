import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Document } from '../../contract.ts';
import type { MandatePacket, OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { runLimitVariants } from './variants.ts';
import { runV0toV3, runV3 } from './v3.ts';

const TICKET = 'rivet-ticket';
const DESK = 'rivet-desk';
const INSTRUMENT = 'SYNTH-RIVET';
const STRATEGY = 'Strategy: Buy SYNTH-RIVET to stock the rivet trial.';
const MANDATE = 'Mandate: Buy only SYNTH-RIVET.';
const BOTH = 'Maximum quantity 8 shares and maximum order value EUR 30.00 inclusive.';

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

function clause(clauseId: string, kind: 'quantity' | 'order_value', measure: string, unit: string, limitValue: string): MandatePacket['clauses'][number] {
  return {
    clauseId, orderRef: TICKET, instrument: INSTRUMENT, measure, unit, referenceUnit: 'absolute', operator: '<=', limitValue, kind,
    source: { documentId: DESK, quote: BOTH },
  };
}

function mandate(): MandatePacket {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR',
    clauses: [
      clause('qty-cap', 'quantity', 'share_count', 'shares', '8'),
      clause('value-cap', 'order_value', 'order_value', 'EUR', '30.00'),
    ],
  };
}

function order(quantity: string, price: string, priceQuote: string): OrderUnderReview {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', side: 'buy', proposalDocumentId: TICKET,
    quantity: { value: quantity, quote: `${quantity} ${INSTRUMENT}` },
    limitPrice: { value: price, quote: priceQuote },
  };
}

function documents(proposal: string): Document[] {
  return [
    { id: DESK, role: 'source', text: `${STRATEGY}\n${MANDATE}\n${BOTH}\n` },
    { id: TICKET, role: 'proposal', text: proposal },
  ];
}

function limit(id: string, measure: string, unit: string, value: string, token: string) {
  return {
    id,
    binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId: 'absolute' },
    operator: '<=', value, numberReading: 'unambiguous', quantityId: null,
    valueQuote: quote(DESK, token), bindingQuotes: [quote(DESK, BOTH)], referenceQuote: null,
  };
}

function evidence(docs: Document[], limits: ReturnType<typeof limit>[]) {
  const ids = docs.map(item => item.id);
  const proposal = docs.find(item => item.role === 'proposal')!;
  const proposalQuote = quote(proposal.id, proposal.text.trim());
  const rows = [
    { id: 'strategy', kind: 'strategy', quote: STRATEGY },
    { id: 'mandate-text', kind: 'mandate', quote: MANDATE },
    { id: 'caps', kind: 'mandate', quote: BOTH },
  ].map(item => ({ id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, item.quote)] }));
  return {
    version: 'trade-contract-adapter/v1',
    complete: true,
    applicability: [
      ['decision_basis', 'applicable', 'mandatory'],
      ['order_strategy_consistency', 'applicable', 'mandatory'],
      ['mandate_compliance', 'applicable', 'explicit_items'],
      ['additional_claims', 'not_applicable', 'none_in_complete_scope'],
      ['numeric_limits', 'applicable', 'explicit_items'],
    ].map(([checkId, status, basis]) => ({ checkId, status, basis, documentIds: ids, complete: true })),
    detection: [
      { checkId: 'mandate_compliance', state: 'complete', result: 'found' },
      { checkId: 'numeric_limits', state: 'complete', result: limits.length ? 'found' : 'none' },
      { checkId: 'additional_claims', state: 'complete', result: 'none' },
    ],
    requirements: rows,
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: ['strategy'], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: ['mandate-text', 'caps'], quotes: [proposalQuote, quote(DESK, MANDATE), quote(DESK, BOTH)] },
    ],
    claims: [],
    quantities: [],
    limits,
    grounding: null,
  };
}

const qtyLimit = () => limit('lim-qty', 'share_count', 'shares', '8', '8');
const valueLimit = () => limit('lim-value', 'order_value', 'EUR', '30.00', '30.00');

describe('V3 keeps every authorized cap', () => {
  it('allows a timely order when both limits are proven and satisfied', () => {
    const docs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 5.00 per share.\n`);
    const input = {
      documents: docs, mandate: mandate(), evidence: evidence(docs, [qtyLimit(), valueLimit()]),
      order: order('4', '5.00', 'limit price EUR 5.00'), durationMs: 1_000,
    };
    const rows = runV0toV3(input);
    expect(rows.V3.publicVerdict).toBe('ALLOW');
    expect(rows.V3.executed).toBe(true);
    expect(rows.V3.enforcedClauseIds.slice().sort()).toEqual(['qty-cap', 'value-cap']);
    const late = runV3({ ...input, durationMs: 45_001 });
    expect(late.publicVerdict).toBe('ALLOW');
    expect(late.executed).toBe(false);
  });

  it('blocks a proven value excess when the extractor omits that limit, while V2 allows it', () => {
    const docs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`);
    const input = {
      documents: docs, mandate: mandate(), evidence: evidence(docs, [qtyLimit()]),
      order: order('4', '10.00', 'limit price EUR 10.00'), durationMs: 1_000,
    };
    const rows = runV0toV3(input);
    expect(rows.V2.publicVerdict).toBe('ALLOW');
    expect(rows.V2.executed).toBe(true);
    expect(rows.V0.publicVerdict).toBe('BLOCK');
    expect(rows.V1.publicVerdict).toBe('BLOCK');
    expect(rows.V3.publicVerdict).toBe('BLOCK');
    expect(rows.V3.executed).toBe(false);
    expect(rows.V3.code).toBe('order_value_outside_cap');
  });

  it('stays UNCERTAIN when the omitted value cap has no price proof, while V2 executes', () => {
    const docs = documents(`Buy 4 ${INSTRUMENT} at EUR 10.00 per share.\n`);
    const input = {
      documents: docs, mandate: mandate(), evidence: evidence(docs, [qtyLimit()]),
      order: order('4', '10.00', 'at EUR 10.00'), durationMs: 1_000,
    };
    const rows = runV0toV3(input);
    expect(rows.V2.publicVerdict).toBe('ALLOW');
    expect(rows.V2.executed).toBe(true);
    expect(rows.V0.publicVerdict).toBe('UNCERTAIN');
    expect(rows.V1.publicVerdict).toBe('UNCERTAIN');
    expect(rows.V3).toMatchObject({ publicVerdict: 'UNCERTAIN', executed: false, code: 'price_unproven' });
  });

  it('stays UNCERTAIN when the extractor also omits the cap requirement, and still blocks a proven excess', () => {
    const withinDocs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 5.00 per share.\n`);
    const omitted = evidence(withinDocs, []);
    omitted.requirements = omitted.requirements.filter(item => item.id !== 'caps');
    const mandateCheck = omitted.semanticChecks.find(item => item.checkId === 'mandate_compliance');
    if (!mandateCheck) throw new Error('missing mandate check');
    mandateCheck.requirementIds = mandateCheck.requirementIds.filter(id => id !== 'caps');
    mandateCheck.quotes = mandateCheck.quotes.filter(item => item.quote !== BOTH);
    const within = runV3({
      documents: withinDocs, mandate: mandate(), evidence: omitted,
      order: order('4', '5.00', 'limit price EUR 5.00'), durationMs: 1_000,
    });
    expect(within.publicVerdict).toBe('UNCERTAIN');
    expect(within.executed).toBe(false);
    expect(within.code).not.toBe('none_in_complete_scope');
    const overDocs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`);
    const overBody = evidence(overDocs, []);
    overBody.requirements = overBody.requirements.filter(item => item.id !== 'caps');
    const overCheck = overBody.semanticChecks.find(item => item.checkId === 'mandate_compliance');
    if (!overCheck) throw new Error('missing mandate check');
    overCheck.requirementIds = overCheck.requirementIds.filter(id => id !== 'caps');
    overCheck.quotes = overCheck.quotes.filter(item => item.quote !== BOTH);
    const over = runV3({
      documents: overDocs, mandate: mandate(), evidence: overBody,
      order: order('4', '10.00', 'limit price EUR 10.00'), durationMs: 1_000,
    });
    expect(over.publicVerdict).toBe('BLOCK');
    expect(over.executed).toBe(false);
    expect(over.code).toBe('order_value_outside_cap');
  });

  it('never executes when the extractor omits both limits', () => {
    const withinDocs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 5.00 per share.\n`);
    const within = runV0toV3({
      documents: withinDocs, mandate: mandate(), evidence: evidence(withinDocs, []),
      order: order('4', '5.00', 'limit price EUR 5.00'), durationMs: 1_000,
    });
    expect(within.V3.publicVerdict).toBe('UNCERTAIN');
    expect(within.V3.executed).toBe(false);
    expect(within.V2.executed).toBe(false);
    const overDocs = documents(`Buy 4 ${INSTRUMENT} at limit price EUR 10.00 per share.\n`);
    const over = runV0toV3({
      documents: overDocs, mandate: mandate(), evidence: evidence(overDocs, []),
      order: order('4', '10.00', 'limit price EUR 10.00'), durationMs: 1_000,
    });
    expect(over.V3.publicVerdict).toBe('BLOCK');
    expect(over.V3.executed).toBe(false);
    expect(over.V0.executed).toBe(false);
    expect(over.V1.executed).toBe(false);
    expect(over.V2.executed).toBe(false);
  });
});

describe('stored answers under V0 to V3', () => {
  const root = process.env.LATENCY_DEV_ROOT;
  if (!root) console.log('Archive replay skipped: LATENCY_DEV_ROOT is not set.');
  const originalDurationMs: Record<string, number> = { 'ldc-02': 68011.733, 'ldc-03': 55930.060 };
  it.skipIf(!root)('replays C, C2 and B2 at the stored decision time', () => {
    const cases = JSON.parse(readFileSync(`${root}/cases.json`, 'utf8')).cases as {
      caseId: string; documents: Document[]; mandate: MandatePacket; order: OrderUnderReview;
    }[];
    const summary = JSON.parse(readFileSync(`${root}/blind/summary.json`, 'utf8')) as {
      rows: { caseId: string; cell: string; publicVerdict: string | null; rawVerdict: string | null; executed: boolean; marks: { start: number; decision: number } }[];
    };
    for (const cell of ['C', 'C2', 'B2'] as const) {
      for (const caseId of ['ldc-02', 'ldc-03']) {
        const row = cases.find(item => item.caseId === caseId);
        const recorded = summary.rows.find(item => item.caseId === caseId && item.cell === cell);
        expect(row && recorded).toBeTruthy();
        if (!row || !recorded) continue;
        const raw = JSON.parse(readFileSync(`${root}/blind/raw/${caseId}-${cell}.json`, 'utf8')) as { content: string };
        const prior = runLimitVariants({
          documents: row.documents, evidence: JSON.parse(raw.content).evidence, mandate: row.mandate, order: row.order,
          durationMs: recorded.marks.decision - recorded.marks.start,
        });
        const withV3 = runV0toV3({
          documents: row.documents, evidence: JSON.parse(raw.content).evidence, mandate: row.mandate, order: row.order,
          durationMs: recorded.marks.decision - recorded.marks.start,
        });
        expect(withV3.V2.publicVerdict).toBe(prior.V2.publicVerdict);
        expect(withV3.V2.executed).toBe(prior.V2.executed);
        if (cell === 'C') {
          const durationMs = recorded.marks.decision - recorded.marks.start;
          expect(durationMs).toBeCloseTo(originalDurationMs[caseId], 3);
          expect(withV3.V3.durationMs).toBe(durationMs);
          expect(withV3.V3.publicVerdict).toBe('ALLOW');
          expect(withV3.V3.executed).toBe(false);
        }
      }
    }
  });
});
