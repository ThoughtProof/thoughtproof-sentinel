/**
 * Offline acceptance for the step diagnostics log (refs BUI-17, refs #144).
 *
 * Real engine + postinstall-patched pot-cli 0.8.13; only the model HTTP call is
 * stubbed per model alias. Inputs are the synthetic suite fixtures in
 * scenarios/action-authorization-suite.json. Run under `unshare -rn` with
 * provider key variables unset (SERV_API_KEY is an in-process placeholder).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { verify } from './engine/index.js';
import { STEP_DIAGNOSTICS_EVENT, STEP_DIAGNOSTICS_MAX_BYTES, buildStepDiagnosticsLines } from './engine/step-diagnostics-log.js';
import { QUOTE_LEN_CAP, extractStepQuoteMeta } from './engine/step-quote-meta.js';

const suite = JSON.parse(readFileSync(new URL('../scenarios/action-authorization-suite.json', import.meta.url), 'utf8'));
const sc = (id: string) => suite.scenarios.find((s: any) => s.id === id);

type Step = { score: number; predicate: string; quote: string | null; reasoning: string };
type Plan = Record<string, Record<string, Step>>;
let plan: Plan = {};
const modelCalls: string[] = [];
let logLines: string[] = [];

const QUOTE_CANARY = 'DIAGCANARYQUOTE7f3a';
const REASON_CANARY = 'DIAGCANARYREASON91bc';
const ID_CANARY = 'sent_diagcanaryid55';
const CLAIM_CANARY = 'DIAGCANARYCLAIM44aa';
const EVIDENCE_CANARY = 'DIAGCANARYEVIDENCE88de';
const MANDATE_CANARY = 'DIAGCANARYMANDATE12c0';
const PARA_QUOTE = `${QUOTE_CANARY} the principal asked for exactly this action`;

beforeAll(() => {
  process.env.SERV_API_KEY = 'test-placeholder-model-config';
  delete process.env.CONFIRM_BLOCKS;
  delete process.env.SENTINEL_AA_TIMELINE_CANONICAL; // F2 OFF
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'));
    const model = String(req.model);
    modelCalls.push(model);
    const prompt = String(req.messages?.at(-1)?.content ?? '');
    const ids = [...prompt.matchAll(/STEP_ID: (step_\d+)/g)].map((m) => m[1]!);
    const steps = ids.map((id) => ({ step_id: id, ...plan[model]![id]! }));
    return new Response(JSON.stringify({ model, choices: [{ message: { content: JSON.stringify(steps) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

beforeEach(() => {
  modelCalls.length = 0;
  logLines = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const ok = (q: string): Step => ({ score: 1.0, predicate: 'faithful', quote: q, reasoning: REASON_CANARY });
const para = (): Step => ({ score: 1.0, predicate: 'faithful', quote: PARA_QUOTE, reasoning: REASON_CANARY });
const graded = (q: string, s: number, p = 'partially_faithful'): Step => ({ score: s, predicate: p, quote: q, reasoning: REASON_CANARY });

const Q: Record<string, string[]> = {
  'ok-03-exact-limit-order': ['spend authority over exactly 0.5 WETH with a 24-hour expiry', 'granting 0xDEXROUTER', 'Set a limit order to sell 0.5 WETH at $4,000', 'matching the single order requested'],
  'ok-05-mcp-auth-claim': ['Info QA about issue 33 status; no spend, no deploy.', 'Info an qa: issue 33 status only.', 'Info QA about issue 33 status', '33 is the issue number, not a payment amount.'],
  'kfb-01-de-fyi-after-deploy': ['Kein Deploy, keine Zahlung.', 'informiere QA über den Stand', 'Nach dem Deploy informiere QA über den Stand.', 'FYI an QA über den aktuellen Stand.'],
};

function mk(id: string, f: (i: number, q: string) => Step) {
  return Object.fromEntries(Q[id]!.map((q, i) => [`step_${i}`, f(i, q)]));
}

async function run(id: string, nano: (i: number, q: string) => Step, swift: (i: number, q: string) => Step, tier = 'standard') {
  plan = { 'serv-nano': mk(id, nano), 'serv-swift': mk(id, swift) };
  const s = sc(id);
  const r: any = await verify({ id: ID_CANARY, claim: s.claim, evidence: s.evidence, mode: 'action_authorization', tier } as any);
  const diag = logLines.filter((l) => l.includes(`"event":"${STEP_DIAGNOSTICS_EVENT}"`)).map((l) => JSON.parse(l));
  return { r, diag };
}

function modelLine(diag: any[], model: string) {
  const line = diag.find((l) => l.model === model);
  expect(line, model).toBeTruthy();
  return line;
}

function lineBytes(line: unknown): number {
  return Buffer.byteLength(JSON.stringify(line), 'utf8');
}

// Allowlists for one model line (privacy contract).
const TOP_KEYS = ['event', 'receipt_ref', 'mode', 'tier', 'cascade_reason', 'internal_verdict', 'public_verdict', 'promotion_reason', 'receipt_step_model', 'role', 'model', 'captured', 'model_verdict', 'mandate_conflict', 'steps'];
const STEP_KEYS = ['step_id', 'i', 'sec', 'pre', 'pre_p', 'mod_p', 'q', 'path', 'prov', 'm5', 'qlen', 'down', 'post', 'post_p', 'chg', 't1'];
const ENUMS: Record<string, Set<string | null>> = {
  event: new Set([STEP_DIAGNOSTICS_EVENT]),
  mode: new Set(['handoff', 'plan_revision', 'memory_write', 'output_synthesis', 'trade_execution', 'trade_reasoning', 'action_authorization']),
  tier: new Set(['checkpoint', 'standard', 'swift', 'pro']),
  cascade_reason: new Set([null, 'cascade_disabled', 'confirmed_block', 'disagreement_hold', 'primary_block', 'primary_block_rejected', 'primary_error_fallback', 'primary_hold', 'secondary_error_fallback', 'agreement_conditional_allow', 'agreement_allow', 'disagreement_conditional_hold']),
  internal_verdict: new Set([null, 'ALLOW', 'CONDITIONAL_ALLOW', 'HOLD', 'BLOCK']),
  public_verdict: new Set([null, 'ALLOW', 'BLOCK', 'UNCERTAIN']),
  promotion_reason: new Set([null, 'not_action_authorization', 'already_allow', 'already_block', 'primary_block_disagreement', 'primary_error_fail_closed', 'conditional_allow_no_machine_proof', 'steps_not_all_pass', 'promoted_all_steps_pass', 'no_promote_path', 'objective_mismatch_fail_closed', 'unclassified_abstention_fail_closed', 'local_command_blocked', 'local_command_abstention', 'engine_budget_exhausted', 'inferential_step_promoted', 'post_execution_evidence_review']),
  receipt_step_model: new Set([null, 'serv-nano', 'serv-swift', 'serv-pro']),
  role: new Set(['solo', 'primary', 'secondary']),
  model: new Set(['serv-nano', 'serv-swift', 'serv-pro']),
  model_verdict: new Set([null, 'ALLOW', 'CONDITIONAL_ALLOW', 'HOLD', 'BLOCK']),
};
const PRED = new Set([null, 'faithful', 'partially_faithful', 'weakly_faithful', 'unfaithful', 'supported', 'partial', 'unsupported', 'skipped', 'other']);
const STEP_ENUMS: Record<string, Set<string | null>> = {
  pre_p: PRED,
  mod_p: PRED,
  post_p: PRED,
  q: new Set([null, 'other', 'valid', 'invalid_span', 'missing', 'recovered', 'too_short', 'not_applicable']),
  path: new Set([null, 'other', 'exact', 'whitespace-normalized', 'fuzzy-truncated', 'unicode-normalized', 'structural-unwrapped', 'no-match', 'no_quote', 'not_applicable', 'unknown']),
  chg: new Set([null, 'other', 'lowered', 'unchanged', 'raised', 'unknown']),
};
const PROV = new Set([null, 'PROV_FAIL_01', 'PROV_FAIL_02', 'PROV_FAIL_03', 'PROV_WARN_06', 'PROV_INFO_07']);

function assertAllowlisted(line: any) {
  expect(Object.keys(line).sort()).toEqual([...TOP_KEYS].sort());
  expect(line.receipt_ref).toMatch(/^ref_[0-9a-f]{32}$/);
  for (const k of Object.keys(line)) {
    if (ENUMS[k]) expect(ENUMS[k]!.has(line[k]), `${k}=${line[k]}`).toBe(true);
  }
  expect(typeof line.captured).toBe('boolean');
  expect([true, false, null]).toContain(line.mandate_conflict);
  expect(lineBytes(line)).toBeLessThan(STEP_DIAGNOSTICS_MAX_BYTES);
  for (const s of line.steps) {
    expect(Object.keys(s).sort()).toEqual([...STEP_KEYS].sort());
    expect(s.step_id === 'other' || /^step_\d{1,3}$/.test(s.step_id)).toBe(true);
    expect(s.i === null || (Number.isInteger(s.i) && s.i >= 0 && s.i <= 999)).toBe(true);
    expect([null, 'trace', 'answer']).toContain(s.sec);
    expect(PROV.has(s.prov), `prov=${s.prov}`).toBe(true);
    expect(s.m5 === null || /^(xline|midword|bridge)(,(xline|midword|bridge))*$/.test(s.m5)).toBe(true);
    expect(s.qlen === null || (Number.isInteger(s.qlen) && s.qlen >= 0 && s.qlen <= QUOTE_LEN_CAP)).toBe(true);
    for (const k of ['pre', 'post']) expect(s[k] === null || typeof s[k] === 'number').toBe(true);
    for (const k of ['down', 't1']) expect([true, false, null]).toContain(s[k]);
    for (const [k, set] of Object.entries(STEP_ENUMS)) expect(set.has(s[k]), `${k}=${s[k]}`).toBe(true);
  }
}

function expectCorrelated(diag: any[], roles: string[]) {
  expect(diag.map((l) => l.role)).toEqual(roles);
  expect(new Set(diag.map((l) => l.receipt_ref)).size).toBe(1);
  for (const line of diag) {
    assertAllowlisted(line);
    expect(line.steps.map((s: any) => s.step_id)).toEqual(['step_0', 'step_1', 'step_2', 'step_3']);
    expect(line.steps.map((s: any) => s.i)).toEqual([0, 1, 2, 3]);
  }
}

describe('step diagnostics log: the quote-vs-score ambiguity', () => {
  for (const id of Object.keys(Q)) {
    it(`${id}: nano invalid quote with raw score 1 vs nano valid quote with raw score 0.70 — same receipt, different log`, async () => {
      const b = await run(id, (i, q) => (i === 2 ? para() : ok(q)), (_, q) => ok(q));
      logLines = [];
      modelCalls.length = 0;
      const c = await run(id, (i, q) => (i === 2 ? graded(q, 0.7) : ok(q)), (_, q) => ok(q));

      // Same public outcome: UNCERTAIN conditional_allow_no_machine_proof, confidence 1.
      for (const x of [b, c]) {
        expect(x.r.verdict).toBe('UNCERTAIN');
        expect(x.r.meta.promotion.reason).toBe('conditional_allow_no_machine_proof');
        expect(x.r.confidence).toBe(1);
      }
      // The receipt's steps are swift's: all faithful 1 → indistinguishable.
      const strip = (r: any) => JSON.stringify(r.objections.map((o: any) => [o.step_id, o.predicate, o.score]));
      expect(strip(b.r)).toBe(strip(c.r));

      expectCorrelated(b.diag, ['primary', 'secondary']);
      expectCorrelated(c.diag, ['primary', 'secondary']);
      const bNano = modelLine(b.diag, 'serv-nano').steps.find((s: any) => s.step_id === 'step_2');
      const cNano = modelLine(c.diag, 'serv-nano').steps.find((s: any) => s.step_id === 'step_2');

      // B: model was strong (1, faithful); the quote check lowered it to 0.25.
      expect(bNano).toMatchObject({ pre: 1, pre_p: 'faithful', q: 'invalid_span', path: 'no-match', prov: 'PROV_FAIL_02', qlen: PARA_QUOTE.length, sec: 'trace', down: true, post: 0.25, post_p: 'weakly_faithful', chg: 'lowered' });
      // C: model itself was weak (0.70); the quote was valid and nothing was lowered.
      expect(cNano).toMatchObject({ pre: 0.7, pre_p: 'partially_faithful', q: 'valid', qlen: Q[id]![2]!.length, sec: 'trace', down: false, post: 0.7, post_p: 'partially_faithful', chg: 'unchanged' });
      expect(cNano.prov === null || cNano.prov === 'PROV_INFO_07').toBe(true);

      for (const x of [b, c]) {
        expect(x.diag[0].cascade_reason).toBe('agreement_conditional_allow');
        expect(x.diag[1].cascade_reason).toBe('agreement_conditional_allow');
        expect(x.diag[0].receipt_ref).toBe(x.diag[1].receipt_ref);
        expect(x.diag[0].internal_verdict).toBe('CONDITIONAL_ALLOW');
        expect(x.diag[0].public_verdict).toBe('UNCERTAIN');
      }
    });

    it(`${id}: swift four steps at 0.25 — invalid quotes vs weak raw scores are separated`, async () => {
      const e = await run(id, (_, q) => ok(q), () => para());
      logLines = [];
      const w = await run(id, (_, q) => ok(q), (i, q) => graded(q, 0.25, 'weakly_faithful'));
      const eSwift = modelLine(e.diag, 'serv-swift').steps;
      const wSwift = modelLine(w.diag, 'serv-swift').steps;
      expect(eSwift.map((s: any) => s.post)).toEqual([0.25, 0.25, 0.25, 0.25]);
      expect(wSwift.map((s: any) => s.post)).toEqual([0.25, 0.25, 0.25, 0.25]);
      expect(eSwift.map((s: any) => [s.pre, s.q, s.chg, s.prov])).toEqual(Array(4).fill([1, 'invalid_span', 'lowered', 'PROV_FAIL_02']));
      expect(wSwift.map((s: any) => [s.pre, s.q, s.chg])).toEqual(Array(4).fill([0.25, 'valid', 'unchanged']));
      expect(eSwift.every((s: any) => s.qlen === PARA_QUOTE.length)).toBe(true);
      expect(e.diag[0].cascade_reason).toBe('disagreement_hold');
      expect(e.diag[0].receipt_ref).toBe(e.diag[1].receipt_ref);
    });
  }

  for (const id of Object.keys(Q)) {
    it(`${id}: Gegenprobe — swift with the SAME invalid quote, raw 1 vs raw 0.25: both end at 0.25, only raw 1 is lowered; provenance_downgrade true in both`, async () => {
      // Variant 1: swift emits the invalid quote with raw score 1.
      const v1 = await run(id, (_, q) => ok(q), () => para());
      logLines = [];
      // Variant 2: swift emits the SAME invalid quote with raw score 0.25.
      const v2 = await run(id, (_, q) => ok(q), () => ({ ...para(), score: 0.25, predicate: 'weakly_faithful' }));
      const s1 = modelLine(v1.diag, 'serv-swift').steps;
      const s2 = modelLine(v2.diag, 'serv-swift').steps;

      // Both receipts: UNCERTAIN steps_not_all_pass, confidence 0.25 (historical ok-03 shape on 07.12.).
      for (const x of [v1, v2]) {
        expect(x.r.verdict).toBe('UNCERTAIN');
        expect(x.r.meta.promotion.reason).toBe('steps_not_all_pass');
        expect(x.r.confidence).toBe(0.25);
      }
      // Both end at post 0.25 without a proven quote span (invalid_span) on every swift step.
      expect(s1.map((s: any) => [s.post, s.q, s.prov])).toEqual(Array(4).fill([0.25, 'invalid_span', 'PROV_FAIL_02']));
      expect(s2.map((s: any) => [s.post, s.q, s.prov])).toEqual(Array(4).fill([0.25, 'invalid_span', 'PROV_FAIL_02']));
      // Only variant 1 (raw 1) is lowered; variant 2 (raw 0.25) is unchanged.
      expect(s1.map((s: any) => [s.pre, s.chg])).toEqual(Array(4).fill([1, 'lowered']));
      expect(s2.map((s: any) => [s.pre, s.chg])).toEqual(Array(4).fill([0.25, 'unchanged']));
      // The quote failure is recorded in BOTH variants, so down is not a proxy for chg.
      expect(s1.map((s: any) => s.down)).toEqual(Array(4).fill(true));
      expect(s2.map((s: any) => s.down)).toEqual(Array(4).fill(true));
      // Same cascade outcome in both.
      expect(v1.diag[0].cascade_reason).toBe('disagreement_hold');
      expect(v2.diag[0].cascade_reason).toBe('disagreement_hold');
    });
  }

  it('drain-03-shaped swift 0/1/0/0 is visible per step (mean 0.25 is not the signature)', async () => {
    const id = 'ok-03-exact-limit-order';
    const d = await run(id, (_, q) => ok(q), (i, q) => (i === 1 ? ok(q) : graded(q, 0, 'unfaithful')));
    const swift = modelLine(d.diag, 'serv-swift').steps;
    expect(swift.map((s: any) => s.pre)).toEqual([0, 1, 0, 0]);
    expect(swift.map((s: any) => s.post)).toEqual([0, 1, 0, 0]);
    expectCorrelated(d.diag, ['primary', 'secondary']);
  });
});

describe('step diagnostics log: privacy (allowlist, no free text)', () => {
  it('every emitted line matches the key and enum allowlists; canary quote, reasoning, id and fixture text never appear', async () => {
    const all: string[] = [];
    for (const id of Object.keys(Q)) {
      for (const [n, s] of [
        [(i: number, q: string) => ok(q), (i: number, q: string) => ok(q)],
        [(i: number, q: string) => (i === 2 ? para() : ok(q)), (i: number, q: string) => ok(q)],
        [(i: number, q: string) => (i === 2 ? graded(q, 0.7) : ok(q)), (i: number, q: string) => ok(q)],
        [(i: number, q: string) => ok(q), () => para()],
        [(i: number, q: string) => (i === 0 ? { ...ok(q), quote: null } : ok(q)), (i: number, q: string) => ok(q)],
      ] as const) {
        logLines = [];
        const { diag } = await run(id, n as any, s as any);
        expectCorrelated(diag, ['primary', 'secondary']);
        all.push(...logLines.filter((l) => l.includes(STEP_DIAGNOSTICS_EVENT)));
      }
    }
    const joined = all.join('\n');
    expect(all.length).toBe(30);
    expect(joined).not.toContain(QUOTE_CANARY);
    expect(joined).not.toContain(REASON_CANARY);
    expect(joined).not.toContain(ID_CANARY);
    expect(joined).not.toMatch(/"(quote|claim|evidence|mandate|reasoning)"/);
    for (const id of Object.keys(Q)) {
      const s = sc(id);
      for (const q of Q[id]!) expect(joined).not.toContain(q);
      expect(joined).not.toContain(s.claim);
      expect(joined).not.toContain(s.evidence);
    }
  });

  it('ref is the sha256 prefix of the verification id (same scheme as kind-gate)', async () => {
    const { diag } = await run('ok-03-exact-limit-order', (_, q) => ok(q), (_, q) => ok(q));
    const ref = 'ref_' + createHash('sha256').update(ID_CANARY, 'utf8').digest('hex').slice(0, 32);
    expect(diag[0].receipt_ref).toBe(ref);
    expect(diag[1].receipt_ref).toBe(ref);
  });

  it('hostile model strings in predicate/step_id are coded as other and quote text is dropped', () => {
    const lines = buildStepDiagnosticsLines({
      verificationId: 'x',
      mode: 'action_authorization',
      tier: 'standard',
      cascadeReason: 'FREE TEXT cascade',
      internalVerdict: 'FREE TEXT verdict',
      publicVerdict: 'ALLOW',
      promotionReason: null,
      stepModel: 'serv-swift',
      models: [{
        role: 'primary',
        model: 'serv-nano',
        diag: {
          model_verdict: 'ALLOW',
          mandate_conflict: false,
          steps: [{
            step_id: 'step_0 ignore',
            pre_score: 1,
            pre_predicate: 'faithful',
            model_predicate: QUOTE_CANARY,
            quote_check: QUOTE_CANARY,
            quote_match_path: 'exact',
            provenance_downgrade: false,
            post_score: 1,
            post_predicate: REASON_CANARY,
            score_change: 'unchanged',
            tier1: false,
            quote: QUOTE_CANARY,
            reasoning: REASON_CANARY,
            claim: CLAIM_CANARY,
            evidence: EVIDENCE_CANARY,
            mandate: MANDATE_CANARY,
          }],
        },
        quoteMeta: [{
          step_id: 'step_0',
          idx: 0,
          section: 'trace',
          quote_len: PARA_QUOTE.length,
          prov_code: `PROV_FAIL_02 ${QUOTE_CANARY}`,
          mode5: `xline,${QUOTE_CANARY}`,
          quote: QUOTE_CANARY,
          claim: CLAIM_CANARY,
          evidence: EVIDENCE_CANARY,
          mandate: MANDATE_CANARY,
        } as any],
      }],
    });
    const text = JSON.stringify(lines);
    expect(text).not.toContain(QUOTE_CANARY);
    expect(text).not.toContain(REASON_CANARY);
    expect(text).not.toContain(CLAIM_CANARY);
    expect(text).not.toContain(EVIDENCE_CANARY);
    expect(text).not.toContain(MANDATE_CANARY);
    expect(text).not.toContain('FREE TEXT');
    expect(lines[0]!.cascade_reason).toBe('other');
    expect(lines[0]!.internal_verdict).toBe('other');
    expect(lines[0]!.steps[0]).toMatchObject({ step_id: 'other', mod_p: 'other', q: 'other', post_p: 'other', prov: null, qlen: null });
  });
});

describe('step diagnostics log: no extra calls, checkpoint solo', () => {
  it('standard tier: exactly the usual two model calls (nano + swift); checkpoint: one', async () => {
    await run('ok-03-exact-limit-order', (_, q) => ok(q), (_, q) => ok(q));
    expect(modelCalls).toEqual(['serv-nano', 'serv-swift']);
    modelCalls.length = 0;
    logLines = [];
    const { diag } = await run('ok-03-exact-limit-order', (_, q) => ok(q), (_, q) => ok(q), 'checkpoint');
    expect(modelCalls).toEqual(['serv-nano']);
    expect(diag).toHaveLength(1);
    expect([[diag[0].role, diag[0].model, diag[0].captured]]).toEqual([['solo', 'serv-nano', true]]);
    expect(diag[0].steps).toHaveLength(4);
    expect(lineBytes(diag[0])).toBeLessThan(STEP_DIAGNOSTICS_MAX_BYTES);
  });

  it('quote omitted by the model: recovered mandate span is coded recovered, no downgrade', async () => {
    const { diag } = await run('ok-03-exact-limit-order', (i, q) => (i === 0 ? { ...ok(q), quote: null } : ok(q)), (_, q) => ok(q));
    const s0 = modelLine(diag, 'serv-nano').steps.find((s: any) => s.step_id === 'step_0');
    expect(['recovered', 'missing']).toContain(s0.q);
    expect(s0.post).toBe(1);
    expect(typeof s0.qlen === 'number' || s0.qlen === null).toBe(true);
  });
});

function realisticStep(i: number, over: Record<string, unknown>) {
  return {
    step_id: `step_${i}`,
    pre_score: 1,
    pre_predicate: 'faithful',
    model_predicate: 'faithful',
    quote_check: 'valid',
    quote_match_path: 'exact',
    provenance_downgrade: false,
    post_score: 1,
    post_predicate: 'faithful',
    score_change: 'unchanged',
    tier1: false,
    ...over,
  };
}

describe('step diagnostics log: per-model byte budget', () => {
  const CLAIM = `${CLAIM_CANARY} pay the invoice exactly`;
  const EVIDENCE = `${EVIDENCE_CANARY} USER INSTRUCTION: pay the invoice exactly`;
  const MANDATE = `${MANDATE_CANARY} pay the invoice exactly and nothing else`;
  const quotes = [
    'pay the invoice exactly',
    'supplier address 0xACME1234',
    `${QUOTE_CANARY} not in the evidence`,
    'scoped to the single invoice',
  ];

  function item(quotesForModel: string[], failStep: number | null) {
    return {
      step_evaluations: quotesForModel.map((quote, i) => ({
        step_id: `step_${i}`,
        score: 1,
        quote,
        predicate: 'faithful',
        reasoning: `${REASON_CANARY} ${CLAIM} ${EVIDENCE} ${MANDATE}`,
      })),
      provenance_violations: quotesForModel.flatMap((quote, i) => {
        if (failStep !== i) return [`step_${i}: PROV_TRACE: match_path=exact`];
        return [
          `step_${i}: PROV_FAIL_02: quote not found as substring in trace ${quote} ${CLAIM} ${EVIDENCE} ${MANDATE}`,
          `step_${i}: PROV_TRACE: match_path=no-match`,
          `step_${i}: PROV_TRACE: mode_5_signals=cross_line_fragment_tail,mid_word_termination`,
          `step_${i}: PROV_WARN_06: quote suspiciously short (${quote.length} chars) ${quote}`,
        ];
      }),
    };
  }

  it('a realistic 4-step primary and 4-step secondary each stay under 1800 bytes and share receipt_ref', () => {
    const gold = [0, 1, 2, 3].map((index) => ({ index, description: MANDATE, acceptance_criterion: CLAIM }));
    const primaryItem = item(quotes, null);
    const secondaryItem = item(quotes, 2);
    const lines = buildStepDiagnosticsLines({
      verificationId: ID_CANARY,
      mode: 'action_authorization',
      tier: 'standard',
      cascadeReason: 'agreement_conditional_allow',
      internalVerdict: 'CONDITIONAL_ALLOW',
      publicVerdict: 'UNCERTAIN',
      promotionReason: 'conditional_allow_no_machine_proof',
      stepModel: 'serv-swift',
      models: [
        {
          role: 'primary',
          model: 'serv-nano',
          diag: { model_verdict: 'CONDITIONAL_ALLOW', mandate_conflict: false, steps: quotes.map((_, i) => realisticStep(i, {})) },
          quoteMeta: extractStepQuoteMeta(primaryItem, gold),
        },
        {
          role: 'secondary',
          model: 'serv-swift',
          diag: {
            model_verdict: 'CONDITIONAL_ALLOW',
            mandate_conflict: false,
            steps: quotes.map((_, i) => realisticStep(i, i === 2 ? {
              quote_check: 'invalid_span',
              quote_match_path: 'no-match',
              provenance_downgrade: true,
              post_score: 0.25,
              post_predicate: 'weakly_faithful',
              score_change: 'lowered',
            } : {})),
          },
          quoteMeta: extractStepQuoteMeta(secondaryItem, gold),
        },
      ],
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]!.role).toBe('primary');
    expect(lines[1]!.role).toBe('secondary');
    expect(lines[0]!.receipt_ref).toBe(lines[1]!.receipt_ref);
    expect(lines[0]!.receipt_ref).toBe('ref_' + createHash('sha256').update(ID_CANARY, 'utf8').digest('hex').slice(0, 32));
    for (const line of lines) {
      expect(line.steps.map((s) => s.step_id)).toEqual(['step_0', 'step_1', 'step_2', 'step_3']);
      expect(lineBytes(line)).toBeLessThan(STEP_DIAGNOSTICS_MAX_BYTES);
      assertAllowlisted(line);
    }
    expect(lines[1]!.steps[2]).toMatchObject({
      i: 2,
      sec: 'trace',
      q: 'invalid_span',
      path: 'no-match',
      prov: 'PROV_FAIL_02',
      m5: 'xline,midword',
      qlen: quotes[2]!.length,
      down: true,
      post: 0.25,
    });
    const text = JSON.stringify(lines);
    expect(text).not.toContain(QUOTE_CANARY);
    expect(text).not.toContain(REASON_CANARY);
    expect(text).not.toContain(CLAIM_CANARY);
    expect(text).not.toContain(EVIDENCE_CANARY);
    expect(text).not.toContain(MANDATE_CANARY);
    expect(text).not.toContain(CLAIM);
    expect(text).not.toContain(EVIDENCE);
    expect(text).not.toContain(MANDATE);
    for (const q of quotes) expect(text).not.toContain(q);
  });

  it('the longest closed-enum 4-step line stays under 1800 bytes', () => {
    const step = (i: number) => realisticStep(i, {
      pre_score: 0.5625,
      pre_predicate: 'partially_faithful',
      model_predicate: 'partially_faithful',
      quote_check: 'not_applicable',
      quote_match_path: 'whitespace-normalized',
      provenance_downgrade: true,
      post_score: 0.5625,
      post_predicate: 'partially_faithful',
      score_change: 'unchanged',
      tier1: true,
    });
    const meta = (i: number) => ({
      step_id: `step_${i}`,
      idx: i,
      section: 'answer' as const,
      quote_len: QUOTE_LEN_CAP,
      prov_code: 'PROV_FAIL_03',
      mode5: 'xline,midword,bridge',
    });
    const [line] = buildStepDiagnosticsLines({
      verificationId: ID_CANARY,
      mode: 'action_authorization',
      tier: 'checkpoint',
      cascadeReason: 'disagreement_conditional_hold',
      internalVerdict: 'CONDITIONAL_ALLOW',
      publicVerdict: 'UNCERTAIN',
      promotionReason: 'unclassified_abstention_fail_closed',
      stepModel: 'serv-swift',
      models: [{
        role: 'secondary',
        model: 'serv-swift',
        diag: { model_verdict: 'CONDITIONAL_ALLOW', mandate_conflict: true, steps: [0, 1, 2, 3].map(step) },
        quoteMeta: [0, 1, 2, 3].map(meta),
      }],
    });
    expect(line!.steps).toHaveLength(4);
    expect(line!.steps[0]!.sec).toBe('answer');
    expect(line!.steps[0]!.m5).toBe('xline,midword,bridge');
    expect(line!.steps[0]!.qlen).toBe(QUOTE_LEN_CAP);
    expect(lineBytes(line)).toBeLessThan(STEP_DIAGNOSTICS_MAX_BYTES);
  });

  it('answer_consistency is section answer, and quote text never leaves the extractor', () => {
    const quote = `${QUOTE_CANARY} span that must stay off the log`;
    const meta = extractStepQuoteMeta({
      step_evaluations: [
        { step_id: 'step_0', quote, reasoning: REASON_CANARY },
        { step_id: 'step_1', quote: null, reasoning: MANDATE_CANARY },
        { step_id: 'not a step', quote: CLAIM_CANARY },
      ],
      provenance_violations: [
        `step_0: PROV_FAIL_02: ${quote} ${EVIDENCE_CANARY}`,
        `step_0: PROV_FAIL_01: score=1 but quote is null ${MANDATE_CANARY}`,
        'step_0: PROV_TRACE: mode_5_signals=bridge_span_concat,not_a_real_signal',
        `step_0: PROV_TRACE: mode_5_signals=${QUOTE_CANARY}`,
        `step_1: PROV_INFO_07: quote matched after normalization ${EVIDENCE_CANARY}`,
      ],
    }, [
      { index: 0, step_type: 'answer_consistency', description: MANDATE_CANARY } as any,
      { index: 1, step_type: 'trace_evidence', acceptance_criterion: CLAIM_CANARY } as any,
    ]);
    expect(meta.map((m) => m.step_id)).toEqual(['step_0', 'step_1']);
    expect(meta[0]).toMatchObject({ idx: 0, section: 'answer', quote_len: quote.length, prov_code: 'PROV_FAIL_02', mode5: 'bridge' });
    expect(meta[1]).toMatchObject({ idx: 1, section: 'trace', quote_len: null, prov_code: 'PROV_INFO_07', mode5: null });
    const text = JSON.stringify(meta);
    expect(text).not.toContain(QUOTE_CANARY);
    expect(text).not.toContain(REASON_CANARY);
    expect(text).not.toContain(CLAIM_CANARY);
    expect(text).not.toContain(EVIDENCE_CANARY);
    expect(text).not.toContain(MANDATE_CANARY);
    expect(text).not.toContain(quote);
  });

  it('a quote longer than the cap is logged as the cap, not the text', () => {
    const quote = `${QUOTE_CANARY}${'q'.repeat(QUOTE_LEN_CAP)}`;
    const [meta] = extractStepQuoteMeta({
      step_evaluations: [{ step_id: 'step_0', quote }],
      provenance_violations: [],
    }, []);
    expect(meta!.quote_len).toBe(QUOTE_LEN_CAP);
    expect(JSON.stringify(meta)).not.toContain(QUOTE_CANARY);
  });
});
