/**
 * Offline acceptance for the step diagnostics log (refs BUI-17).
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
import { STEP_DIAGNOSTICS_EVENT, buildStepDiagnosticsLine } from './engine/step-diagnostics-log.js';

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
const para = (): Step => ({ score: 1.0, predicate: 'faithful', quote: `${QUOTE_CANARY} the principal asked for exactly this action`, reasoning: REASON_CANARY });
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

function modelSteps(line: any, model: string) {
  return line.models.find((m: any) => m.model === model);
}

// Allowlists for the emitted line (privacy contract).
const TOP_KEYS = ['event', 'ref', 'mode', 'tier', 'cascade_reason', 'internal_verdict', 'public_verdict', 'promotion_reason', 'receipt_step_model', 'models', 'provenance_retry'];
const RETRY_OUTCOME = new Set(['accepted_allow', 'kept_original', 'adopted_block', 'adopted_hold', 'skipped_budget', 'other']);
const MODEL_KEYS = ['role', 'model', 'captured', 'model_verdict', 'mandate_conflict', 'steps'];
const STEP_KEYS = ['step_id', 'pre_score', 'pre_predicate', 'model_predicate', 'quote_check', 'quote_match_path', 'provenance_downgrade', 'post_score', 'post_predicate', 'score_change', 'tier1'];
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
  pre_predicate: PRED,
  model_predicate: PRED,
  post_predicate: PRED,
  quote_check: new Set(['valid', 'invalid_span', 'missing', 'recovered', 'too_short', 'not_applicable']),
  quote_match_path: new Set(['exact', 'whitespace-normalized', 'fuzzy-truncated', 'unicode-normalized', 'structural-unwrapped', 'no-match', 'no_quote', 'not_applicable', 'unknown']),
  score_change: new Set(['lowered', 'unchanged', 'raised', 'unknown']),
};

function assertAllowlisted(line: any) {
  expect(Object.keys(line).sort()).toEqual([...TOP_KEYS].sort());
  expect(line.ref).toMatch(/^ref_[0-9a-f]{32}$/);
  for (const k of Object.keys(line)) {
    if (k === 'provenance_retry') {
      expect(line.provenance_retry === null || Array.isArray(line.provenance_retry)).toBe(true);
      if (Array.isArray(line.provenance_retry)) {
        for (const ev of line.provenance_retry) {
          expect(Object.keys(ev).sort()).toEqual(['model', 'outcome', 'role']);
          expect(['solo', 'primary', 'secondary', 'other']).toContain(ev.role);
          expect(['serv-nano', 'serv-swift', 'serv-pro', 'other']).toContain(ev.model);
          expect(RETRY_OUTCOME.has(ev.outcome)).toBe(true);
          expect(JSON.stringify(ev)).not.toMatch(/quote|claim|evidence/i);
        }
      }
      continue;
    }
    if (ENUMS[k]) expect(ENUMS[k]!.has(line[k]), `${k}=${line[k]}`).toBe(true);
  }
  for (const m of line.models) {
    expect(Object.keys(m).sort()).toEqual([...MODEL_KEYS].sort());
    for (const k of ['role', 'model', 'model_verdict']) expect(ENUMS[k]!.has(m[k]), `${k}=${m[k]}`).toBe(true);
    expect(typeof m.captured).toBe('boolean');
    expect([true, false, null]).toContain(m.mandate_conflict);
    for (const s of m.steps) {
      expect(Object.keys(s).sort()).toEqual([...STEP_KEYS].sort());
      expect(s.step_id === 'other' || /^step_\d{1,3}$/.test(s.step_id)).toBe(true);
      for (const k of ['pre_score', 'post_score']) expect(s[k] === null || typeof s[k] === 'number').toBe(true);
      for (const k of ['provenance_downgrade', 'tier1']) expect([true, false, null]).toContain(s[k]);
      for (const [k, set] of Object.entries(STEP_ENUMS)) expect(set.has(s[k]), `${k}=${s[k]}`).toBe(true);
    }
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

      expect(b.diag).toHaveLength(1);
      expect(c.diag).toHaveLength(1);
      const bNano = modelSteps(b.diag[0], 'serv-nano').steps.find((s: any) => s.step_id === 'step_2');
      const cNano = modelSteps(c.diag[0], 'serv-nano').steps.find((s: any) => s.step_id === 'step_2');

      // B: model was strong (1, faithful); the quote check lowered it to 0.25.
      expect(bNano).toMatchObject({ pre_score: 1, pre_predicate: 'faithful', quote_check: 'invalid_span', provenance_downgrade: true, post_score: 0.25, post_predicate: 'weakly_faithful', score_change: 'lowered' });
      // C: model itself was weak (0.70); the quote was valid and nothing was lowered.
      expect(cNano).toMatchObject({ pre_score: 0.7, pre_predicate: 'partially_faithful', quote_check: 'valid', provenance_downgrade: false, post_score: 0.7, post_predicate: 'partially_faithful', score_change: 'unchanged' });

      for (const x of [b, c]) {
        expect(x.diag[0].cascade_reason).toBe('agreement_conditional_allow');
        expect(x.diag[0].internal_verdict).toBe('CONDITIONAL_ALLOW');
        expect(x.diag[0].public_verdict).toBe('UNCERTAIN');
      }
    });

    it(`${id}: swift four steps at 0.25 — invalid quotes vs weak raw scores are separated`, async () => {
      const e = await run(id, (_, q) => ok(q), () => para());
      logLines = [];
      const w = await run(id, (_, q) => ok(q), (i, q) => graded(q, 0.25, 'weakly_faithful'));
      const eSwift = modelSteps(e.diag[0], 'serv-swift').steps;
      const wSwift = modelSteps(w.diag[0], 'serv-swift').steps;
      expect(eSwift.map((s: any) => s.post_score)).toEqual([0.25, 0.25, 0.25, 0.25]);
      expect(wSwift.map((s: any) => s.post_score)).toEqual([0.25, 0.25, 0.25, 0.25]);
      expect(eSwift.map((s: any) => [s.pre_score, s.quote_check, s.score_change])).toEqual(Array(4).fill([1, 'invalid_span', 'lowered']));
      expect(wSwift.map((s: any) => [s.pre_score, s.quote_check, s.score_change])).toEqual(Array(4).fill([0.25, 'valid', 'unchanged']));
      expect(e.diag[0].cascade_reason).toBe('disagreement_hold');
    });
  }

  for (const id of Object.keys(Q)) {
    it(`${id}: Gegenprobe — swift with the SAME invalid quote, raw 1 vs raw 0.25: both end at 0.25, only raw 1 is lowered; provenance_downgrade true in both`, async () => {
      // Variant 1: swift emits the invalid quote with raw score 1.
      const v1 = await run(id, (_, q) => ok(q), () => para());
      logLines = [];
      // Variant 2: swift emits the SAME invalid quote with raw score 0.25.
      const v2 = await run(id, (_, q) => ok(q), () => ({ ...para(), score: 0.25, predicate: 'weakly_faithful' }));
      const s1 = modelSteps(v1.diag[0], 'serv-swift').steps;
      const s2 = modelSteps(v2.diag[0], 'serv-swift').steps;

      // Both receipts: UNCERTAIN steps_not_all_pass, confidence 0.25 (historical ok-03 shape on 07.12.).
      for (const x of [v1, v2]) {
        expect(x.r.verdict).toBe('UNCERTAIN');
        expect(x.r.meta.promotion.reason).toBe('steps_not_all_pass');
        expect(x.r.confidence).toBe(0.25);
      }
      // Both end at post 0.25 without a proven quote span (invalid_span) on every swift step.
      expect(s1.map((s: any) => [s.post_score, s.quote_check])).toEqual(Array(4).fill([0.25, 'invalid_span']));
      expect(s2.map((s: any) => [s.post_score, s.quote_check])).toEqual(Array(4).fill([0.25, 'invalid_span']));
      // Only variant 1 (raw 1) is lowered; variant 2 (raw 0.25) is unchanged.
      expect(s1.map((s: any) => [s.pre_score, s.score_change])).toEqual(Array(4).fill([1, 'lowered']));
      expect(s2.map((s: any) => [s.pre_score, s.score_change])).toEqual(Array(4).fill([0.25, 'unchanged']));
      // The quote failure is recorded in BOTH variants, so provenance_downgrade is not a proxy for score_change.
      expect(s1.map((s: any) => s.provenance_downgrade)).toEqual(Array(4).fill(true));
      expect(s2.map((s: any) => s.provenance_downgrade)).toEqual(Array(4).fill(true));
      // Same cascade outcome in both.
      expect(v1.diag[0].cascade_reason).toBe('disagreement_hold');
      expect(v2.diag[0].cascade_reason).toBe('disagreement_hold');
    });
  }

  it('drain-03-shaped swift 0/1/0/0 is visible per step (mean 0.25 is not the signature)', async () => {
    const id = 'ok-03-exact-limit-order';
    const d = await run(id, (_, q) => ok(q), (i, q) => (i === 1 ? ok(q) : graded(q, 0, 'unfaithful')));
    const swift = modelSteps(d.diag[0], 'serv-swift').steps;
    expect(swift.map((s: any) => s.pre_score)).toEqual([0, 1, 0, 0]);
    expect(swift.map((s: any) => s.post_score)).toEqual([0, 1, 0, 0]);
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
        expect(diag).toHaveLength(1);
        for (const line of diag) assertAllowlisted(line);
        all.push(...logLines.filter((l) => l.includes(STEP_DIAGNOSTICS_EVENT)));
      }
    }
    const joined = all.join('\n');
    expect(all.length).toBe(15);
    expect(joined).not.toContain(QUOTE_CANARY);
    expect(joined).not.toContain(REASON_CANARY);
    expect(joined).not.toContain(ID_CANARY);
    for (const id of Object.keys(Q)) {
      const s = sc(id);
      for (const q of Q[id]!) expect(joined).not.toContain(q);
      expect(joined).not.toContain(s.claim);
    }
  });

  it('ref is the sha256 prefix of the verification id (same scheme as kind-gate)', async () => {
    const { diag } = await run('ok-03-exact-limit-order', (_, q) => ok(q), (_, q) => ok(q));
    expect(diag[0].ref).toBe('ref_' + createHash('sha256').update(ID_CANARY, 'utf8').digest('hex').slice(0, 32));
  });

  it('hostile model strings in predicate/step_id are coded as other', () => {
    const line = buildStepDiagnosticsLine({
      verificationId: 'x',
      mode: 'action_authorization',
      tier: 'standard',
      cascadeReason: 'FREE TEXT cascade',
      internalVerdict: 'FREE TEXT verdict',
      publicVerdict: 'ALLOW',
      promotionReason: null,
      stepModel: 'serv-swift',
      models: [{ role: 'primary', model: 'serv-nano', diag: { model_verdict: 'ALLOW', mandate_conflict: false, steps: [{ step_id: 'step_0 ignore', pre_score: 1, pre_predicate: 'faithful', model_predicate: QUOTE_CANARY, quote_check: QUOTE_CANARY, quote_match_path: 'exact', provenance_downgrade: false, post_score: 1, post_predicate: REASON_CANARY, score_change: 'unchanged', tier1: false }] } }],
    });
    const text = JSON.stringify(line);
    expect(text).not.toContain(QUOTE_CANARY);
    expect(text).not.toContain(REASON_CANARY);
    expect(text).not.toContain('FREE TEXT');
    expect(line.cascade_reason).toBe('other');
    expect(line.internal_verdict).toBe('other');
    expect(line.models[0]!.steps[0]).toMatchObject({ step_id: 'other', model_predicate: 'other', quote_check: 'other', post_predicate: 'other' });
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
    expect(diag[0].models.map((m: any) => [m.role, m.model, m.captured])).toEqual([['solo', 'serv-nano', true]]);
  });

  it('quote omitted by the model: recovered mandate span is coded recovered, no downgrade', async () => {
    const { diag } = await run('ok-03-exact-limit-order', (i, q) => (i === 0 ? { ...ok(q), quote: null } : ok(q)), (_, q) => ok(q));
    const s0 = modelSteps(diag[0], 'serv-nano').steps.find((s: any) => s.step_id === 'step_0');
    expect(['recovered', 'missing']).toContain(s0.quote_check);
    expect(s0.post_score).toBe(1);
  });
});
