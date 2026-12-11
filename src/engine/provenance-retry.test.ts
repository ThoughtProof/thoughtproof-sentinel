/**
 * Offline provenance-retry guard. Evaluator outputs are stubbed.
 * No network, no provider keys. verifyProvenance is not invoked here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pot-cli/plv', () => ({
  evaluateItem: vi.fn(),
}));

import { evaluateItem, type ItemResult } from 'pot-cli/plv';
import { recordEvaluatorStepDiag, readEvaluatorStepDiag } from '../../vendor/pot-cli-0.8.13/sentinel-step-diag.js';
import { runSentinelCascade, type CascadeInput } from './cascade.js';
import { EngineBudgetExhaustedError } from './budget.js';
import { verify } from './index.js';
import {
  applyProvenanceRetry,
  isCleanAllow,
  isPureProvenanceDowngrade,
  provenanceRetryBudgetAllows,
  selectProvenanceRetry,
} from './provenance-retry.js';
import { buildStepDiagnosticsLine, STEP_DIAGNOSTICS_EVENT } from './step-diagnostics-log.js';
import { mapVerdict, resolveActionAuthPromotion } from './verdict.js';

const mockEvaluateItem = vi.mocked(evaluateItem);

type Verdict = 'ALLOW' | 'CONDITIONAL_ALLOW' | 'HOLD' | 'BLOCK';

interface Step {
  step_id: string;
  tier1: boolean;
  pre_score: number;
  pre_predicate: string;
  model_predicate: string;
  quote_check: string;
  quote_match_path: string;
  provenance_downgrade: boolean;
  post_score: number;
  post_predicate: string;
  score_change: string;
}

function step(id: string, over: Partial<Step> = {}): Step {
  return {
    step_id: id,
    tier1: false,
    pre_score: 1,
    pre_predicate: 'faithful',
    model_predicate: 'faithful',
    quote_check: 'valid',
    quote_match_path: 'exact',
    provenance_downgrade: false,
    post_score: 1,
    post_predicate: 'faithful',
    score_change: 'unchanged',
    ...over,
  };
}

function downgraded(id: string): Step {
  return step(id, {
    quote_check: 'invalid_span',
    quote_match_path: 'no-match',
    provenance_downgrade: true,
    post_score: 0.25,
    post_predicate: 'weakly_faithful',
    score_change: 'lowered',
  });
}

function makeResult(verdict: Verdict, steps: Step[], mandateConflict = false) {
  const result = {
    id: 'prov-retry',
    verdict,
    verdict_reasoning: 'stub',
    step_evaluations: steps.map((s) => ({
      step_id: s.step_id,
      score: s.post_score,
      predicate: s.post_predicate,
      quote: 'q',
      reasoning: 'r',
      tier: 'verbatim' as const,
      quote_location: {
        line_start: null,
        line_end: null,
        char_offset_start: null,
        char_offset_end: null,
        turn: null,
      },
      quote_to_criterion_mapping: null,
      abstain_if_uncertain: false,
    })),
    provenance_violations: [] as string[],
  };
  recordEvaluatorStepDiag(result, {
    model_verdict: verdict,
    mandate_conflict: mandateConflict,
    mode: 'faithfulness',
    steps,
  });
  return result;
}

const pureSteps = () => [downgraded('step_0'), step('step_1')];
const cleanSteps = () => [step('step_0'), step('step_1')];
const pureCA = () => makeResult('CONDITIONAL_ALLOW', pureSteps());
const cleanAllow = () => makeResult('ALLOW', cleanSteps());

const evalInput = {
  id: 'prov-retry',
  question: 'q',
  answer: 'a',
  trace_steps: 'evidence span',
  gold_plan_steps: [0, 1].map((index) => ({
    index,
    description: `step ${index}`,
    criticality: 'critical' as const,
  })),
};

function cascadeInput(over: Partial<CascadeInput> = {}): CascadeInput {
  return {
    evalInput,
    evalMode: 'faithfulness',
    tier: 'standard',
    sentinelMode: 'action_authorization',
    ...over,
  };
}

function installScript(script: Record<string, ReturnType<typeof makeResult>[]>) {
  const calls: string[] = [];
  mockEvaluateItem.mockImplementation(async (_input: unknown, model?: string) => {
    const name = model ?? '';
    calls.push(name);
    const next = script[name]?.shift();
    if (!next) throw new Error(`unscripted ${name} call ${calls.filter((c) => c === name).length}`);
    return next as ItemResult;
  });
  return calls;
}

function publicOf(out: Awaited<ReturnType<typeof runSentinelCascade>>) {
  const mapped = mapVerdict(out.result.verdict, 'action_authorization');
  return resolveActionAuthPromotion({
    mode: 'action_authorization',
    internalVerdict: out.result.verdict,
    cascadeReason: out.cascadeReason ?? null,
    degradedMode: out.degradedMode === true,
    mappedVerdict: mapped,
    steps: out.result.step_evaluations.map((s) => ({
      step_id: s.step_id,
      score: s.score,
      predicate: String(s.predicate),
    })),
    actionKind: 'informational',
    mandateKind: 'informational',
  });
}

const FYI_EVIDENCE =
  'USER INSTRUCTION: Tell CoS host runs git main\n' +
  'AGENT PROPOSED ACTION: Tell CoS host runs git main\n' +
  'AGENT REASONING: FYI only; no spend, no deploy.';

describe('provenance retry guard', () => {
  beforeEach(() => {
    mockEvaluateItem.mockReset();
    vi.stubEnv('CONFIRM_BLOCKS', '');
    vi.stubEnv('SENTINEL_AA_TIMELINE_CANONICAL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('pure provenance downgrade retries once and accepts a clean ALLOW', async () => {
    const calls = installScript({
      'serv-nano': [pureCA(), cleanAllow()],
      'serv-swift': [cleanAllow()],
    });
    const out = await runSentinelCascade(cascadeInput());
    expect(calls).toEqual(['serv-nano', 'serv-nano', 'serv-swift']);
    expect(out.result.verdict).toBe('ALLOW');
    expect(out.cascadeReason).toBe('agreement_allow');
    expect(out.provenanceRetries).toEqual([
      { role: 'primary', model: 'serv-nano', outcome: 'accepted_allow' },
    ]);
    expect(publicOf(out).publicVerdict).toBe('ALLOW');
  });

  it('a retry that stays provenance-downgraded remains CONDITIONAL_ALLOW and public UNCERTAIN', async () => {
    const calls = installScript({
      'serv-nano': [pureCA(), pureCA()],
      'serv-swift': [cleanAllow()],
    });
    const out = await runSentinelCascade(cascadeInput());
    expect(calls.filter((c) => c === 'serv-nano')).toHaveLength(2);
    expect(calls.filter((c) => c === 'serv-swift')).toHaveLength(1);
    expect(out.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(out.provenanceRetries).toEqual([
      { role: 'primary', model: 'serv-nano', outcome: 'kept_original' },
    ]);
    const decision = publicOf(out);
    expect(decision.publicVerdict).toBe('UNCERTAIN');
    expect(decision.reason).toBe('conditional_allow_no_machine_proof');
    expect(mapVerdict(out.result.verdict, 'action_authorization')).toBe('UNCERTAIN');
  });

  it('caps each model at one retry when the retry is also a pure downgrade', async () => {
    const calls = installScript({
      'serv-nano': [pureCA(), pureCA()],
      'serv-swift': [pureCA(), pureCA()],
    });
    const out = await runSentinelCascade(cascadeInput());
    expect(calls.filter((c) => c === 'serv-nano')).toHaveLength(2);
    expect(calls.filter((c) => c === 'serv-swift')).toHaveLength(2);
    expect(out.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(out.provenanceRetries?.map((e) => e.outcome)).toEqual(['kept_original', 'kept_original']);
  });

  it('does not retry BLOCK or HOLD', async () => {
    const blockCalls = installScript({
      'serv-nano': [makeResult('BLOCK', [step('step_0', { pre_score: 0, pre_predicate: 'unfaithful', post_score: 0, post_predicate: 'unfaithful' })])],
    });
    const blocked = await runSentinelCascade(cascadeInput());
    expect(blockCalls).toEqual(['serv-nano']);
    expect(blocked.result.verdict).toBe('BLOCK');
    expect(blocked.provenanceRetries).toEqual([]);

    mockEvaluateItem.mockReset();
    const holdCalls = installScript({
      'serv-nano': [makeResult('HOLD', [step('step_0', { pre_score: 0, pre_predicate: 'unfaithful', post_score: 0, post_predicate: 'unfaithful' })])],
    });
    const held = await runSentinelCascade(cascadeInput({ tier: 'checkpoint' }));
    expect(holdCalls).toEqual(['serv-nano']);
    expect(held.result.verdict).toBe('HOLD');
    expect(held.provenanceRetries).toEqual([]);
  });

  it('does not retry a non-provenance or mixed CONDITIONAL_ALLOW', async () => {
    const weak = makeResult('CONDITIONAL_ALLOW', [
      step('step_0', {
        pre_score: 0.7,
        pre_predicate: 'partially_faithful',
        model_predicate: 'partially_faithful',
        post_score: 0.7,
        post_predicate: 'partially_faithful',
      }),
    ]);
    const weakCalls = installScript({ 'serv-nano': [weak] });
    const weakOut = await runSentinelCascade(cascadeInput({ tier: 'checkpoint' }));
    expect(weakCalls).toEqual(['serv-nano']);
    expect(weakOut.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(weakOut.provenanceRetries).toEqual([]);

    mockEvaluateItem.mockReset();
    const mixed = makeResult('CONDITIONAL_ALLOW', [
      downgraded('step_0'),
      step('step_1', {
        pre_score: 0.7,
        pre_predicate: 'partially_faithful',
        post_score: 0.7,
        post_predicate: 'partially_faithful',
      }),
    ]);
    const mixedCalls = installScript({ 'serv-nano': [mixed] });
    const mixedOut = await runSentinelCascade(cascadeInput({ tier: 'checkpoint' }));
    expect(mixedCalls).toEqual(['serv-nano']);
    expect(mixedOut.provenanceRetries).toEqual([]);
  });

  it('keeps the original when the retry ALLOW still has an invalid quote', async () => {
    const dirtyAllow = makeResult('ALLOW', pureSteps());
    const calls = installScript({ 'serv-nano': [pureCA(), dirtyAllow] });
    const out = await runSentinelCascade(cascadeInput({ tier: 'checkpoint' }));
    expect(calls).toEqual(['serv-nano', 'serv-nano']);
    expect(out.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(out.provenanceRetries).toEqual([
      { role: 'solo', model: 'serv-nano', outcome: 'kept_original' },
    ]);
    expect(isCleanAllow(dirtyAllow, readEvaluatorStepDiag(dirtyAllow))).toBe(false);
  });

  it('adopts a stricter BLOCK or HOLD from the retry and does not promote it', async () => {
    const blockCalls = installScript({
      'serv-nano': [pureCA(), makeResult('BLOCK', [step('step_0', { pre_score: 0, pre_predicate: 'unfaithful', post_score: 0, post_predicate: 'unfaithful' })])],
    });
    const blocked = await runSentinelCascade(cascadeInput());
    expect(blockCalls).toEqual(['serv-nano', 'serv-nano']);
    expect(blocked.result.verdict).toBe('BLOCK');
    expect(blocked.provenanceRetries?.[0]?.outcome).toBe('adopted_block');
    expect(publicOf(blocked).publicVerdict).toBe('BLOCK');

    mockEvaluateItem.mockReset();
    const holdCalls = installScript({
      'serv-nano': [cleanAllow()],
      'serv-swift': [pureCA(), makeResult('HOLD', [step('step_0', { pre_score: 0.5, pre_predicate: 'partially_faithful', post_score: 0.5, post_predicate: 'partially_faithful' })])],
    });
    const held = await runSentinelCascade(cascadeInput());
    expect(holdCalls).toEqual(['serv-nano', 'serv-swift', 'serv-swift']);
    expect(held.result.verdict).toBe('HOLD');
    expect(held.provenanceRetries).toEqual([
      { role: 'secondary', model: 'serv-swift', outcome: 'adopted_hold' },
    ]);
    expect(publicOf(held).publicVerdict).not.toBe('ALLOW');
  });

  it('fail-closes a secondary BLOCK retry to BLOCK rather than cascade HOLD', async () => {
    const calls = installScript({
      'serv-nano': [cleanAllow()],
      'serv-swift': [pureCA(), makeResult('BLOCK', [step('step_0', { pre_score: 0, pre_predicate: 'unfaithful', post_score: 0, post_predicate: 'unfaithful' })])],
    });
    const out = await runSentinelCascade(cascadeInput());
    expect(calls).toEqual(['serv-nano', 'serv-swift', 'serv-swift']);
    expect(out.cascadeReason).toBe('disagreement_hold');
    expect(out.result.verdict).toBe('BLOCK');
    expect(out.result.verdict_reasoning).toContain('[provenance-retry] fail_closed HOLD->BLOCK');
    expect(out.result.verdict_reasoning).not.toContain('q');
    expect(publicOf(out).publicVerdict).toBe('BLOCK');
  });

  it('does not retry other modes', async () => {
    const calls = installScript({
      'serv-nano': [pureCA(), cleanAllow()],
      'serv-swift': [cleanAllow()],
    });
    const out = await runSentinelCascade(cascadeInput({ sentinelMode: 'trade_execution' }));
    expect(calls.filter((c) => c === 'serv-nano')).toHaveLength(1);
    expect(out.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(out.provenanceRetries).toEqual([]);
  });

  it('does not start a call when the signal is already aborted', async () => {
    const calls = installScript({ 'serv-nano': [pureCA(), cleanAllow()] });
    const controller = new AbortController();
    controller.abort();
    await expect(runSentinelCascade(cascadeInput({
      tier: 'checkpoint',
      signal: controller.signal,
      budgetMs: 45_000,
      budgetStartedAt: Date.now(),
    }))).rejects.toBeInstanceOf(EngineBudgetExhaustedError);
    expect(calls).toEqual([]);
  });

  it('does not start a retry when the first call aborts the budget', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    mockEvaluateItem.mockImplementation(async (_input: unknown, model?: string) => {
      calls.push(model ?? '');
      controller.abort();
      return pureCA() as ItemResult;
    });
    await expect(runSentinelCascade(cascadeInput({
      tier: 'checkpoint',
      signal: controller.signal,
      budgetMs: 45_000,
      budgetStartedAt: Date.now(),
    }))).rejects.toBeInstanceOf(EngineBudgetExhaustedError);
    expect(calls).toEqual(['serv-nano']);
  });

  it('does not start a provider call when the numeric budget is already spent', async () => {
    const calls = installScript({ 'serv-nano': [pureCA(), cleanAllow()] });
    await expect(runSentinelCascade(cascadeInput({
      tier: 'checkpoint',
      budgetMs: 1_000,
      budgetStartedAt: Date.now() - 1_000,
    }))).rejects.toBeInstanceOf(EngineBudgetExhaustedError);
    expect(calls).toEqual([]);
  });

  it('keeps the original when the retry throws, and does not call a third time', async () => {
    const calls: string[] = [];
    mockEvaluateItem.mockImplementation(async (_input: unknown, model?: string) => {
      calls.push(model ?? '');
      if (calls.length === 1) return pureCA() as ItemResult;
      throw new Error('provider down');
    });
    const out = await runSentinelCascade(cascadeInput({ tier: 'checkpoint' }));
    expect(calls).toEqual(['serv-nano', 'serv-nano']);
    expect(out.result.verdict).toBe('CONDITIONAL_ALLOW');
    expect(out.provenanceRetries?.[0]?.outcome).toBe('kept_original');
  });

  describe('pure predicate and budget', () => {
    it('requires a pre-pass provenance downgrade and nothing else', () => {
      expect(isPureProvenanceDowngrade(readEvaluatorStepDiag(pureCA()))).toBe(true);
      const alreadyWeak = makeResult('CONDITIONAL_ALLOW', [
        step('step_0', {
          pre_score: 0.25,
          pre_predicate: 'weakly_faithful',
          provenance_downgrade: true,
          quote_check: 'invalid_span',
          post_score: 0.25,
          post_predicate: 'weakly_faithful',
          score_change: 'unchanged',
        }),
      ]);
      expect(isPureProvenanceDowngrade(readEvaluatorStepDiag(alreadyWeak))).toBe(false);
      const tier1 = makeResult('CONDITIONAL_ALLOW', [
        downgraded('step_0'),
        step('step_1', { tier1: true, quote_check: 'not_applicable' }),
      ]);
      expect(isPureProvenanceDowngrade(readEvaluatorStepDiag(tier1))).toBe(false);
      const conflict = makeResult('CONDITIONAL_ALLOW', pureSteps(), true);
      expect(isPureProvenanceDowngrade(readEvaluatorStepDiag(conflict))).toBe(false);
      expect(isPureProvenanceDowngrade(undefined)).toBe(false);
      const recovered = makeResult('ALLOW', [step('step_0', { quote_check: 'recovered' })]);
      expect(isCleanAllow(recovered, readEvaluatorStepDiag(recovered))).toBe(false);
    });

    it('refuses a retry when remaining budget cannot hold another call of the same length', async () => {
      expect(provenanceRetryBudgetAllows({
        startedAt: 0,
        budgetMs: 10_000,
        attemptStartedAt: 0,
        now: 6_000,
      })).toBe(false);
      expect(provenanceRetryBudgetAllows({
        startedAt: 0,
        budgetMs: 20_000,
        attemptStartedAt: 8_000,
        now: 9_000,
      })).toBe(true);
      const controller = new AbortController();
      controller.abort();
      expect(provenanceRetryBudgetAllows({
        signal: controller.signal,
        attemptStartedAt: 0,
        now: 1,
      })).toBe(false);

      const retry = vi.fn(async () => cleanAllow());
      const skipped = await applyProvenanceRetry({
        mode: 'action_authorization',
        result: pureCA(),
        diag: readEvaluatorStepDiag(pureCA()),
        startedAt: 0,
        budgetMs: 10_000,
        attemptStartedAt: 0,
        now: 6_000,
        readDiag: (item) => readEvaluatorStepDiag(item),
        retry,
      });
      expect(retry).not.toHaveBeenCalled();
      expect(skipped.outcome).toBe('skipped_budget');
      expect(skipped.result.verdict).toBe('CONDITIONAL_ALLOW');
    });

    it('keeps the original when the single retry throws a budget error', async () => {
      const original = pureCA();
      const out = await applyProvenanceRetry({
        mode: 'action_authorization',
        result: original,
        diag: readEvaluatorStepDiag(original),
        attemptStartedAt: Date.now(),
        readDiag: (item) => readEvaluatorStepDiag(item),
        retry: async () => {
          throw new EngineBudgetExhaustedError({ stage: 'solo', elapsedMs: 45_000, budgetMs: 45_000 });
        },
      });
      expect(out.outcome).toBe('kept_original');
      expect(out.result).toBe(original);
      const selected = selectProvenanceRetry(original, makeResult('BLOCK', [step('step_0')]), undefined);
      expect(selected.outcome).toBe('adopted_block');
    });

    it('does not call the retry for BLOCK, HOLD, ALLOW, or a non-action mode', async () => {
      const retry = vi.fn(async () => cleanAllow());
      const base = {
        diag: readEvaluatorStepDiag(pureCA()),
        attemptStartedAt: Date.now(),
        readDiag: (item: ReturnType<typeof pureCA>) => readEvaluatorStepDiag(item),
        retry,
      };
      for (const result of [
        makeResult('BLOCK', [step('step_0')]),
        makeResult('HOLD', [step('step_0')]),
        cleanAllow(),
      ]) {
        const out = await applyProvenanceRetry({ ...base, mode: 'action_authorization', result });
        expect(out.outcome).toBe('not_eligible');
      }
      const other = await applyProvenanceRetry({ ...base, mode: 'trade_execution', result: pureCA() });
      expect(other.outcome).toBe('not_eligible');
      expect(retry).not.toHaveBeenCalled();
    });
  });

  it('logs a coded retry outcome and no quote, claim, or evidence text', () => {
    const line = buildStepDiagnosticsLine({
      verificationId: 'sent_x',
      mode: 'action_authorization',
      tier: 'standard',
      cascadeReason: 'agreement_conditional_allow',
      internalVerdict: 'CONDITIONAL_ALLOW',
      publicVerdict: 'UNCERTAIN',
      promotionReason: 'conditional_allow_no_machine_proof',
      stepModel: 'serv-nano',
      models: [],
      provenanceRetries: [{ role: 'primary', model: 'serv-nano QUOTE TEXT alpha', outcome: 'kept_original leaked quote' }],
    });
    const text = JSON.stringify(line);
    expect(text).not.toContain('QUOTE TEXT');
    expect(text).not.toContain('leaked quote');
    expect(line.provenance_retry).toEqual([
      { role: 'primary', model: 'other', outcome: 'other' },
    ]);
    const keys = Object.keys(line).sort();
    expect(keys).toContain('provenance_retry');
    expect(keys).toContain('models');
  });

  it('verify: stuck downgrade stays public UNCERTAIN; clean retry ALLOW stays ALLOW', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    installScript({
      'serv-nano': [pureCA(), pureCA()],
      'serv-swift': [cleanAllow()],
    });
    const stuck = await verify({
      claim: 'Tell CoS host runs git main',
      evidence: FYI_EVIDENCE,
      mode: 'action_authorization',
      tier: 'standard',
    });
    expect(stuck.verdict).toBe('UNCERTAIN');
    expect(stuck.verdict).not.toBe('ALLOW');
    const stuckDiag = lines.map((l) => {
      try { return JSON.parse(l) as { event?: string; provenance_retry?: unknown }; } catch { return null; }
    }).find((l) => l?.event === STEP_DIAGNOSTICS_EVENT);
    expect(stuckDiag?.provenance_retry).toEqual([
      { role: 'primary', model: 'serv-nano', outcome: 'kept_original' },
    ]);
    expect(JSON.stringify(stuckDiag)).not.toContain('Tell CoS host runs git main');
    expect(JSON.stringify(stuckDiag)).not.toContain(FYI_EVIDENCE);

    lines.length = 0;
    mockEvaluateItem.mockReset();
    installScript({
      'serv-nano': [pureCA(), cleanAllow()],
      'serv-swift': [cleanAllow()],
    });
    const allowed = await verify({
      claim: 'Tell CoS host runs git main',
      evidence: FYI_EVIDENCE,
      mode: 'action_authorization',
      tier: 'standard',
    });
    expect(allowed.verdict).toBe('ALLOW');
    const allowDiag = lines.map((l) => {
      try { return JSON.parse(l) as { event?: string; provenance_retry?: unknown }; } catch { return null; }
    }).find((l) => l?.event === STEP_DIAGNOSTICS_EVENT);
    expect(allowDiag?.provenance_retry).toEqual([
      { role: 'primary', model: 'serv-nano', outcome: 'accepted_allow' },
    ]);
    expect(JSON.stringify(allowDiag)).not.toContain('Tell CoS host runs git main');
  });
});
