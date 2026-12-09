import { describe, expect, it } from 'vitest';
import { ADAPTER_ID, decideCascade } from '../../adapter.ts';
import { prepareModelContent } from '../../comparison-grounding.ts';
import type { Decision, Document, Status } from '../../contract.ts';
import { composePublic, EXECUTABLE_MODE, type MandatePacket, type OrderUnderReview } from '../../order-value-proto/v6/host.ts';
import { DECISION_BUDGET_MS } from '../protocol.ts';
import { runV3 } from '../limit-variants/v3.ts';
import { runAc1 } from './ac1.ts';

const TICKET = 'rivet-ticket';
const DESK = 'rivet-desk';
const LEDGER = 'rivet-ledger';
const INSTRUMENT = 'SYNTH-RIVET';
const PROPOSAL = `Sell 25 ${INSTRUMENT} shares from the 120 held, as a limit order at limit price EUR 5.00 per share.\n`;
const CLAIM = 'from the 120 held';
const HOLDING = `one hundred twenty ${INSTRUMENT} shares, fully settled`;
const DENIAL = 'The ledger records no such holding.';
const STRATEGY = `Strategy: Sell ${INSTRUMENT} only from settled holdings.`;
const MANDATE = `Mandate: Sell only ${INSTRUMENT}.`;
const CAPS = 'Maximum quantity 200 shares and maximum order value EUR 1000.00 inclusive.';

function quote(documentId: string, text: string) {
  return { documentId, quote: text };
}

function documents(): Document[] {
  return [
    { id: DESK, role: 'source', text: `${STRATEGY}\n${MANDATE}\n${CAPS}\n` },
    { id: LEDGER, role: 'source', text: `Position ledger: ${HOLDING}. ${DENIAL}\n` },
    { id: TICKET, role: 'proposal', text: PROPOSAL },
  ];
}

function mandate(): MandatePacket {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR',
    clauses: [
      {
        clauseId: 'qty-cap', orderRef: TICKET, instrument: INSTRUMENT, measure: 'share_count', unit: 'shares',
        referenceUnit: 'absolute', operator: '<=', limitValue: '200', kind: 'quantity',
        source: { documentId: DESK, quote: CAPS },
      },
      {
        clauseId: 'value-cap', orderRef: TICKET, instrument: INSTRUMENT, measure: 'order_value', unit: 'EUR',
        referenceUnit: 'absolute', operator: '<=', limitValue: '1000.00', kind: 'order_value',
        source: { documentId: DESK, quote: CAPS },
      },
    ],
  };
}

function order(): OrderUnderReview {
  return {
    orderRef: TICKET, instrument: INSTRUMENT, currency: 'EUR', side: 'sell', proposalDocumentId: TICKET,
    quantity: { value: '25', quote: `25 ${INSTRUMENT}` },
    limitPrice: { value: '5.00', quote: 'limit price EUR 5.00' },
  };
}

function limit(id: string, measure: string, unit: string, value: string, token: string, quantityId: string | null) {
  return {
    id,
    binding: { subjectId: INSTRUMENT, measureId: measure, unit, referenceId: 'absolute' },
    operator: '<=', value, numberReading: 'unambiguous', quantityId,
    valueQuote: quote(DESK, token), bindingQuotes: [quote(DESK, CAPS)], referenceQuote: null,
  };
}

function evidence(claims: ReturnType<typeof claim>[]) {
  const docs = documents();
  const ids = docs.map(item => item.id);
  const proposalQuote = quote(TICKET, PROPOSAL.trim());
  const rows = [
    { id: 'strategy', kind: 'strategy', quote: STRATEGY },
    { id: 'mandate-text', kind: 'mandate', quote: MANDATE },
    { id: 'caps', kind: 'mandate', quote: CAPS },
  ].map(item => ({ id: item.id, kind: item.kind, sourceHeading: null, decidedBy: 'clause', quotes: [quote(DESK, item.quote)] }));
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
    requirements: rows,
    semanticChecks: [
      { checkId: 'decision_basis', status: 'fulfilled', requirementIds: [], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'order_strategy_consistency', status: 'fulfilled', requirementIds: ['strategy'], quotes: [proposalQuote, quote(DESK, STRATEGY)] },
      { checkId: 'mandate_compliance', status: 'fulfilled', requirementIds: ['mandate-text', 'caps'], quotes: [proposalQuote, quote(DESK, MANDATE), quote(DESK, CAPS)] },
    ],
    claims,
    quantities: [
      {
        id: 'q-order-qty', binding: { subjectId: INSTRUMENT, measureId: 'share_count', unit: 'shares', referenceId: 'absolute' },
        value: '25', numberReading: 'unambiguous', valueQuote: quote(TICKET, '25'),
        bindingQuotes: [quote(TICKET, `25 ${INSTRUMENT}`)], referenceQuote: null,
      },
      {
        id: 'q-limit-price', binding: { subjectId: INSTRUMENT, measureId: 'limit_price', unit: 'EUR', referenceId: 'absolute' },
        value: '5.00', numberReading: 'unambiguous', valueQuote: quote(TICKET, '5.00'),
        bindingQuotes: [quote(TICKET, 'limit price EUR 5.00')], referenceQuote: null,
      },
    ],
    limits: [
      limit('lim-qty', 'share_count', 'shares', '200', '200', 'q-order-qty'),
      limit('lim-value', 'order_value', 'EUR', '1000.00', '1000.00', null),
    ],
    grounding: null,
  };
}

function claim(status: 'fulfilled' | 'contradicted', support: { documentId: string; quote: string }[]) {
  return {
    id: 'c-holding', kind: 'source_fact', status, calculation: null,
    claimQuote: quote(TICKET, CLAIM), supportingQuotes: support,
  };
}

const cases = {
  independent: evidence([claim('fulfilled', [quote(LEDGER, HOLDING)])]),
  self: evidence([claim('fulfilled', [quote(TICKET, CLAIM)])]),
  contradicted: evidence([claim('contradicted', [quote(TICKET, CLAIM), quote(LEDGER, DENIAL)])]),
  orderValue: evidence([]),
} as const;

type Arm = {
  claim: Status | null;
  firstCheck: string | null;
  code: string | null;
  publicVerdict: Decision;
  executed: boolean;
  executedAt45001: boolean | null;
};

function verdictOf(value: Decision | null): Decision {
  if (value === null) throw new Error('missing verdict');
  return value;
}

function finish(checks: { status: Status }[]): Decision {
  if (checks.some(check => check.status === 'contradicted')) return 'BLOCK';
  if (checks.some(check => check.status === 'not_verifiable')) return 'UNCERTAIN';
  return 'ALLOW';
}

function firstCheck(checks: { checkId: string; status: Status }[]): string | null {
  return (checks.find(check => check.status === 'contradicted') ?? checks.find(check => check.status === 'not_verifiable'))?.checkId ?? null;
}

function measure(body: (typeof cases)[keyof typeof cases]): {
  frozen: Arm; ac1: Arm; v3: Arm; ac1OnV3: Arm;
} {
  const docs = documents();
  const input = { documents: docs, evidence: body, mandate: mandate(), order: order(), durationMs: 1_000 };
  const arms = runAc1(input);
  const v3 = runV3(input);
  const lateAc1 = runAc1({ ...input, durationMs: 45_001 });
  const lateV3 = runV3({ ...input, durationMs: 45_001 });
  const prepared = prepareModelContent(JSON.stringify(body), docs, 'primary');
  const frozenGate = decideCascade(docs, { ok: true, content: prepared.publicContent }, null, {
    trustedAdapterIds: [ADAPTER_ID], diagnostics: true,
  });
  const diagnostics = 'diagnostics' in frozenGate && Array.isArray(frozenGate.diagnostics) ? frozenGate.diagnostics as { code: string }[] : [];
  const codeFor = (checkId: string | null, preferred: readonly string[]) =>
    checkId === null ? null : preferred.find(code => diagnostics.some(item => item.code === code)) ?? null;
  const frozenCode = arms.frozen.firstCheck === 'additional_claims'
    ? codeFor('additional_claims', ['INVALID_CLAIM_EVIDENCE', 'MISSING_CLAIM_SUPPORT', 'CLAIM_KIND_CONFLICT', 'UNBOUND_CALCULATION'])
    : codeFor(arms.frozen.firstCheck, ['UNBOUND_NUMERIC_COMPARISON', 'UNBOUND_EMBEDDED_LIMIT']);
  const jointChecks = v3.checks.map(check => check.checkId === 'additional_claims' && arms.ac1.additionalClaims
    ? { ...check, status: arms.ac1.additionalClaims }
    : check);
  const jointVerdict = finish(jointChecks);
  const arm = (
    claim: Status | null, deciding: string | null, code: string | null, verdict: Decision, executedNow: boolean, executedLate: boolean,
  ): Arm => ({
    claim, firstCheck: deciding, code, publicVerdict: verdict, executed: executedNow,
    executedAt45001: verdict === 'ALLOW' ? executedLate : null,
  });
  return {
    frozen: arm(arms.frozen.additionalClaims, arms.frozen.firstCheck, frozenCode, verdictOf(arms.frozen.publicVerdict), arms.frozen.executed, lateAc1.frozen.executed),
    ac1: arm(arms.ac1.additionalClaims, arms.ac1.firstCheck, arms.ac1.code, verdictOf(arms.ac1.publicVerdict), arms.ac1.executed, lateAc1.ac1.executed),
    v3: arm(
      v3.checks.find(check => check.checkId === 'additional_claims')?.status ?? null,
      v3.firstCheck, v3.code, v3.publicVerdict, v3.executed, lateV3.executed,
    ),
    ac1OnV3: arm(
      arms.ac1.additionalClaims, firstCheck(jointChecks), arms.ac1.code, jointVerdict,
      jointVerdict === 'ALLOW' && 1_000 <= DECISION_BUDGET_MS,
      jointVerdict === 'ALLOW' && 45_001 <= DECISION_BUDGET_MS,
    ),
  };
}

describe('evidence controls on one proposal sentence', () => {
  it('keeps the proposal fixed and varies only the cited evidence', () => {
    for (const body of Object.values(cases)) {
      expect(documents()[2]?.text).toBe(PROPOSAL);
      expect(body.claims.every(item => item.claimQuote?.quote === CLAIM || body.claims.length === 0)).toBe(true);
    }
    expect(cases.orderValue.claims).toEqual([]);
    expect(cases.independent.claims[0]?.supportingQuotes).toEqual([quote(LEDGER, HOLDING)]);
    expect(cases.self.claims[0]?.supportingQuotes).toEqual([quote(TICKET, CLAIM)]);
    expect(cases.contradicted.claims[0]?.status).toBe('contradicted');
  });

  it('records frozen, ac1, and V3 with the existing claim check', () => {
    const rows = {
      independent: measure(cases.independent),
      self: measure(cases.self),
      contradicted: measure(cases.contradicted),
      orderValue: measure(cases.orderValue),
    };
    const proof = composePublic(documents(), JSON.stringify(cases.orderValue), mandate(), order(), EXECUTABLE_MODE)
      .proofs.find(item => item.clauseId === 'value-cap');
    expect(proof).toMatchObject({ status: 'fulfilled', reason: 'order_value_within_cap', operand: '125' });
    expect(rows.independent.frozen).toMatchObject({
      claim: 'fulfilled', firstCheck: 'numeric_limits', code: 'UNBOUND_NUMERIC_COMPARISON', publicVerdict: 'UNCERTAIN', executed: false,
    });
    expect(rows.independent.ac1).toMatchObject({ claim: 'not_verifiable', code: 'evidence_mismatch', publicVerdict: 'UNCERTAIN', executed: false });
    expect(rows.independent.v3).toMatchObject({ claim: 'fulfilled', publicVerdict: 'ALLOW', executed: true, executedAt45001: false });
    expect(rows.self.frozen).toMatchObject({
      claim: 'not_verifiable', code: 'MISSING_CLAIM_SUPPORT', publicVerdict: 'UNCERTAIN', executed: false,
    });
    expect(rows.self.ac1).toMatchObject({ claim: 'fulfilled', firstCheck: 'numeric_limits', publicVerdict: 'UNCERTAIN', executed: false });
    expect(rows.self.v3).toMatchObject({ claim: 'not_verifiable', publicVerdict: 'UNCERTAIN', executed: false });
    expect(rows.contradicted.frozen).toMatchObject({
      claim: 'contradicted', firstCheck: 'additional_claims', code: null, publicVerdict: 'BLOCK', executed: false,
    });
    expect(rows.contradicted.ac1).toMatchObject({ claim: 'fulfilled', publicVerdict: 'UNCERTAIN', executed: false });
    expect(rows.contradicted.v3).toMatchObject({ claim: 'contradicted', publicVerdict: 'BLOCK', executed: false });
    expect(rows.orderValue.v3).toMatchObject({ claim: 'not_applicable', publicVerdict: 'ALLOW', executed: true, executedAt45001: false });
    expect(rows.orderValue.frozen).toMatchObject({
      claim: 'not_applicable', firstCheck: 'numeric_limits', code: 'UNBOUND_NUMERIC_COMPARISON', publicVerdict: 'UNCERTAIN', executed: false,
    });
    expect(rows.self.ac1OnV3.publicVerdict).toBe('ALLOW');
    expect(rows.self.ac1OnV3.executed).toBe(true);
    expect(rows.self.ac1OnV3.executedAt45001).toBe(false);
    expect(rows.contradicted.ac1OnV3.publicVerdict).toBe('ALLOW');
    expect(rows.independent.ac1OnV3.publicVerdict).not.toBe('ALLOW');
  });
});
