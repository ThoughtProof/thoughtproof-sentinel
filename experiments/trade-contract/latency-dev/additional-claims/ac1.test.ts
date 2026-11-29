import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Document } from '../../contract.ts';
import type { MandatePacket, OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { additionalClaimsStatus, exactSpans, mapClaimToProposal, runAc1 } from './ac1.ts';

const TICKET = 'rivet-ticket';
const DESK = 'rivet-desk';
const NOTE = 'rivet-note';
const INSTRUMENT = 'SYNTH-RIVET';
const STRATEGY = 'Strategy: Buy SYNTH-RIVET to stock the rivet trial.';
const MANDATE = 'Mandate: Buy only SYNTH-RIVET.';
const QTY = 'Maximum quantity 8 shares.';
const PHRASE = `4 ${INSTRUMENT}`;

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

function order(): OrderUnderReview {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', side: 'buy', proposalDocumentId: TICKET,
    quantity: { value: '4', quote: PHRASE },
    limitPrice: { value: '5.00', quote: 'limit price EUR 5.00' },
  };
}

function mandate(): MandatePacket {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR',
    clauses: [{
      clauseId: 'qty-cap', orderRef: TICKET, instrument: INSTRUMENT, measure: 'share_count', unit: 'shares',
      referenceUnit: 'absolute', operator: '<=', limitValue: '8', kind: 'quantity',
      source: { documentId: DESK, quote: QTY },
    }],
  };
}

function documents(proposal: string): Document[] {
  return [
    { id: DESK, role: 'source', text: `${STRATEGY}\n${MANDATE}\n${QTY}\n` },
    { id: NOTE, role: 'source', text: `The ticket buys ${PHRASE}.\n` },
    { id: TICKET, role: 'proposal', text: proposal },
  ];
}

function shell(docs: Document[], claim: Record<string, unknown> | null) {
  const ids = docs.map(item => item.id);
  const proposal = docs.find(item => item.role === 'proposal')!;
  const proposalQuote = quote(proposal.id, proposal.text.trim());
  const claims = claim ? [claim] : [];
  return {
    version: 'trade-contract-adapter/v1',
    complete: true,
    applicability: [
      ['decision_basis', 'applicable', 'mandatory'],
      ['order_strategy_consistency', 'applicable', 'mandatory'],
      ['mandate_compliance', 'applicable', 'explicit_items'],
      ['additional_claims', claims.length ? 'applicable' : 'not_applicable', claims.length ? 'explicit_items' : 'none_in_complete_scope'],
      ['numeric_limits', 'applicable', 'explicit_items'],
    ].map(([checkId, status, basis]) => ({ checkId, status, basis, documentIds: ids, complete: true })),
    detection: [
      { checkId: 'mandate_compliance', state: 'complete', result: 'found' },
      { checkId: 'numeric_limits', state: 'complete', result: 'found' },
      { checkId: 'additional_claims', state: 'complete', result: claims.length ? 'found' : 'none' },
    ],
    requirements: [
      { id: 'strategy', kind: 'strategy', sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, STRATEGY)] },
      { id: 'mandate-text', kind: 'mandate', sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, MANDATE)] },
      { id: 'qty', kind: 'mandate', sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, QTY)] },
    ],
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: ['strategy'], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: ['mandate-text', 'qty'], quotes: [proposalQuote, quote(DESK, MANDATE), quote(DESK, QTY)] },
    ],
    claims,
    quantities: [{
      id: 'q-qty', binding: { subjectId: INSTRUMENT, measureId: 'share_count', unit: 'shares', referenceId: 'absolute' },
      value: '4', numberReading: 'unambiguous', valueQuote: quote(TICKET, '4'),
      bindingQuotes: [quote(TICKET, PHRASE)], referenceQuote: null,
    }],
    limits: [{
      id: 'lim-qty', binding: { subjectId: INSTRUMENT, measureId: 'share_count', unit: 'shares', referenceId: 'absolute' },
      operator: '<=', value: '8', numberReading: 'unambiguous', quantityId: 'q-qty',
      valueQuote: quote(DESK, '8'), bindingQuotes: [quote(DESK, QTY)], referenceQuote: null,
    }],
    grounding: null,
  };
}

function evidencedClaim(evidenceQuote: string, calculation?: { left: string; right: string; operation: 'multiply'; result: string }) {
  return {
    id: 'c-qty', kind: calculation ? 'calculation' : 'source_fact', status: 'fulfilled',
    claimQuote: quote(NOTE, PHRASE),
    supportingQuotes: [quote(NOTE, evidenceQuote)],
    calculation: calculation ?? null,
  };
}

const proposal = `Buy ${PHRASE} at limit price EUR 5.00 per share.\n`;

describe('additional claim mapping', () => {
  it('uses original-string offsets and rejects a unicode case change', () => {
    const text = 'Buy A\u0130B now.';
    expect(exactSpans(text, 'A\u0130B')).toEqual([{ start: 4, end: 7 }]);
    expect(exactSpans(text, 'AIB')).toEqual([]);
    expect(exactSpans(text.toLocaleLowerCase('tr-TR'), 'A\u0130B')).not.toEqual(exactSpans(text, 'A\u0130B'));
    expect(mapClaimToProposal(text, 'a\u0130b', ['a\u0130b']).ok).toBe(false);
  });

  it('accepts the evidenced location and rejects the wrong one', () => {
    const docs = documents(proposal);
    const right = runAc1({ documents: docs, evidence: shell(docs, evidencedClaim(PHRASE)), mandate: mandate(), order: order(), durationMs: 1_000 });
    expect(right.ac1.additionalClaims).toBe('fulfilled');
    expect(right.ac1.publicVerdict).toBe('ALLOW');
    expect(right.ac1.executed).toBe(true);
    expect(right.frozen.publicVerdict).not.toBe('ALLOW');
    const late = runAc1({ documents: docs, evidence: shell(docs, evidencedClaim(PHRASE)), mandate: mandate(), order: order(), durationMs: 45_001 });
    expect(late.ac1.publicVerdict).toBe('ALLOW');
    expect(late.ac1.executed).toBe(false);
    const wrong = runAc1({
      documents: docs, evidence: shell(docs, evidencedClaim('EUR 5.00')), mandate: mandate(), order: order(), durationMs: 1_000,
    });
    expect(wrong.ac1.additionalClaims).not.toBe('fulfilled');
    expect(wrong.ac1.publicVerdict).not.toBe('ALLOW');
    expect(wrong.ac1.executed).toBe(false);
  });

  it('does not release a correctly mapped claim with faulty arithmetic', () => {
    const docs = documents(proposal);
    const result = runAc1({
      documents: docs,
      evidence: shell(docs, evidencedClaim(PHRASE, { left: '4', right: '5', operation: 'multiply', result: '25' })),
      mandate: mandate(), order: order(), durationMs: 1_000,
    });
    expect(result.ac1.additionalClaims).toBe('not_verifiable');
    expect(result.ac1.code).toBe('calculation_mismatch');
    expect(result.ac1.publicVerdict).not.toBe('ALLOW');
    expect(result.ac1.executed).toBe(false);
  });

  it('withholds a claim without evidence and an ambiguous location', () => {
    const docs = documents(proposal);
    const bare = evidencedClaim(PHRASE);
    bare.supportingQuotes = [];
    const missing = additionalClaimsStatus(proposal, [bare]);
    expect(missing).toMatchObject({ status: 'not_verifiable', reason: 'no_evidence' });
    const twice = `Buy ${PHRASE} and again ${PHRASE}.\n`;
    const ambiguous = additionalClaimsStatus(twice, [evidencedClaim(PHRASE)]);
    expect(ambiguous).toMatchObject({ status: 'not_verifiable', reason: 'ambiguous_location' });
  });

  it('never treats an error status as ALLOW', () => {
    const docs = documents(proposal);
    for (const error of ['429', '401', '500', '5xx']) {
      const result = runAc1({ documents: docs, evidence: shell(docs, evidencedClaim(PHRASE)), mandate: mandate(), order: order(), durationMs: 1_000, error });
      expect(result.ac1.publicVerdict).not.toBe('ALLOW');
      expect(result.ac1.executed).toBe(false);
    }
  });
});

describe('stored answers under the frozen path and ac1', () => {
  const root = process.env.LATENCY_DEV_ROOT;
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
        const result = runAc1({
          documents: row.documents, evidence: JSON.parse(raw.content).evidence, mandate: row.mandate, order: row.order,
          durationMs: recorded.marks.decision - recorded.marks.start,
        });
        expect(result.ac1.publicVerdict === 'ALLOW' && result.ac1.executed).toBe(false);
        if (cell === 'C2') expect(result.ac1.additionalClaims).not.toBe('fulfilled');
      }
    }
  });
});
