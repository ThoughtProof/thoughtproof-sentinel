/**
 * Sentinel Cascade Runner
 *
 * Executes verification through pot-cli's cascade or solo evaluation.
 * Pure computation — takes config + mode output, returns results.
 *
 * Sentinel tiers:
 * - checkpoint: Nano solo (1 model call)
 * - standard: Nano→Pro cascade (1-2 model calls)
 *
 * Reliability Option 3: optional AbortSignal + engine budget race on each
 * provider call. Late results after abort never decide the outcome.
 */

import {
  evaluateItem,
  type EvalInput,
  type EvalOptions,
  type ItemResult,
  type EvalMode,
} from 'pot-cli/plv';
import { MALFORMED_NANO_STEP_MARKER } from '../../vendor/pot-cli-0.8.13/nano-step-contract.js';
import { readEvaluatorStepDiag } from '../../vendor/pot-cli-0.8.13/sentinel-step-diag.js';

import { runCascade, type CascadeConfig } from 'pot-cli/cascade';
import type { SentinelMode, SentinelTier } from '../types.js';
import { TIER_CONFIGS } from '../tiers.js';
import { assertPotCliIntegrity } from './pot-cli-integrity.js';
import {
  EngineBudgetExhaustedError,
  raceAgainstBudget,
  type BudgetStage,
} from './budget.js';
import {
  applyProvenanceRetry,
  type ProvenanceRetryEvent,
  type ProvenanceRetryRole,
} from './provenance-retry.js';

export interface CascadeInput {
  evalInput: EvalInput;
  evalMode: EvalMode;
  tier: SentinelTier;
  /** Engine budget abort — when aborted, in-flight eval is abandoned. */
  signal?: AbortSignal;
  /** Wall-clock start for elapsed reporting (defaults to now). */
  budgetStartedAt?: number;
  budgetMs?: number;
  /**
   * trade_execution only. Asks the vendored pot-cli patch to use the strict
   * nano contract. Other modes leave the published evaluator untouched.
   */
  nanoStepContract?: boolean;
  /**
   * Sentinel mode. The provenance retry runs only for action_authorization.
   * Omitted or any other mode leaves the evaluator call count unchanged.
   */
  sentinelMode?: SentinelMode;
}

export interface CascadeOutput {
  result: ItemResult;
  modelsUsed: string[];
  cascadeReason?: string;
  /** pot-cli cascade degradedMode (primary/secondary error paths). */
  degradedMode?: boolean;
  /** True if cascade completed under budget without abort. */
  budget_ok?: boolean;
  /** Cascade error strings (primary_error_fallback and similar). */
  cascadeErrors?: string[];
  /**
   * True when the primary threw MalformedNanoStepError and the secondary ran.
   * HTTP 401/429/5xx are primary errors too, but they are not this flag.
   */
  malformedStepFallback?: boolean;
  /**
   * Model whose step_evaluations are on the receipt. This is the secondary
   * only when that call returned a result. A swift call that was attempted
   * and failed leaves the primary's steps, so this stays serv-nano.
   */
  stepModel?: string;
  /**
   * Diagnostics only (step diagnostics log). Per-model step records captured
   * inside the patched evaluator before/after the quote check. Never read by
   * verdict, score or promotion logic.
   */
  stepDiagnostics?: CascadeStepDiagnostics[];
  /**
   * Provenance retries that were eligible. One entry per model evaluation
   * that matched the trigger (including budget skips). Empty when none did.
   * Coded outcome only — no quote, claim, or evidence text.
   */
  provenanceRetries?: ProvenanceRetryEvent[];
}

export interface CascadeStepDiagnostics {
  role: 'solo' | 'primary' | 'secondary';
  /** Model alias Sentinel passed to evaluateItem for this stage. */
  model: string;
  /** Evaluator step diagnostics for this model's ItemResult, if captured. */
  diag: unknown;
}

/**
 * Run verification through the appropriate cascade for the given tier.
 *
 * - checkpoint: Nano solo (single evaluateItem call)
 * - standard: Nano→Pro cascade (runCascade with early-exit)
 */
export async function runSentinelCascade(input: CascadeInput): Promise<CascadeOutput> {
  // Fail closed before any model call when the loaded pot-cli build lacks the
  // vendored patches (e.g. postinstall skipped). See pot-cli-integrity.ts.
  assertPotCliIntegrity();
  const tierConfig = TIER_CONFIGS[input.tier];
  const stages = tierConfig.cascade;
  const startedAt = input.budgetStartedAt ?? Date.now();
  const budgetMs = input.budgetMs;
  const signal = input.signal;

  const evalOptions: EvalOptions = {
    mode: input.evalMode,
    maxTokens: 4096,
    ...(input.nanoStepContract ? { nanoStepContract: true } : {}),
  };

  // Partial knowledge for budget exhaustion: only BLOCK is preservable.
  let knownInternalVerdict: string | null = null;
  let stage: BudgetStage = 'pre_cascade';
  const modelsUsedAcc: string[] = [];
  const provenanceRetries: ProvenanceRetryEvent[] = [];

  const budgetBlocksProviderCall = (): boolean => {
    if (signal?.aborted) return true;
    if (budgetMs == null) return false;
    return Date.now() - startedAt >= budgetMs;
  };

  const throwBudget = (): never => {
    throw new EngineBudgetExhaustedError({
      stage,
      elapsedMs: Date.now() - startedAt,
      budgetMs,
      knownInternalVerdict,
      modelsUsed: [...modelsUsedAcc],
    });
  };

  /** BLOCK from a provenance retry wins over a cascade HOLD that softened it. */
  const stricterVerdict = (verdict: string): ItemResult['verdict'] => {
    if (provenanceRetries.some((e) => e.outcome === 'adopted_block')) return 'BLOCK';
    if (provenanceRetries.some((e) => e.outcome === 'adopted_hold') && verdict !== 'BLOCK') return 'HOLD';
    if (verdict === 'ALLOW' || verdict === 'CONDITIONAL_ALLOW' || verdict === 'HOLD' || verdict === 'BLOCK') {
      return verdict;
    }
    return 'HOLD';
  };

  const evaluate = async (modelAlias: string, evalInput: EvalInput): Promise<ItemResult> => {
    // Infer stage from call order for standard cascade.
    if (stages.length === 1) {
      stage = 'solo';
    } else if (!modelsUsedAcc.includes(stages[0])) {
      stage = 'primary';
    } else {
      stage = 'secondary';
    }

    // Do not start a provider call once the request budget is already spent.
    if (budgetBlocksProviderCall()) throwBudget();

    const invoke = async (): Promise<{ result: ItemResult; attemptStartedAt: number }> => {
      if (budgetBlocksProviderCall()) throwBudget();
      const attemptStartedAt = Date.now();
      const work = evaluateItem(evalInput, modelAlias, evalOptions).then((result) => {
        // Record restrictive knowledge only after successful completion.
        if (result.verdict === 'BLOCK') {
          knownInternalVerdict = 'BLOCK';
        }
        if (!modelsUsedAcc.includes(modelAlias)) {
          modelsUsedAcc.push(modelAlias);
        }
        return result;
      });
      if (!signal) return { result: await work, attemptStartedAt };
      const result = await raceAgainstBudget(work, {
        signal,
        stage,
        startedAt,
        budgetMs,
        knownInternalVerdict: () => knownInternalVerdict,
        modelsUsed: () => [...modelsUsedAcc],
      });
      return { result, attemptStartedAt };
    };

    const first = await invoke();
    const role: ProvenanceRetryRole =
      stage === 'solo' || stage === 'primary' || stage === 'secondary' ? stage : 'primary';
    const applied = await applyProvenanceRetry({
      mode: input.sentinelMode,
      result: first.result,
      diag: readEvaluatorStepDiag(first.result),
      signal,
      startedAt,
      budgetMs,
      attemptStartedAt: first.attemptStartedAt,
      readDiag: (item) => readEvaluatorStepDiag(item),
      retry: async () => (await invoke()).result,
    });
    if (applied.outcome !== 'not_eligible') {
      provenanceRetries.push({ role, model: modelAlias, outcome: applied.outcome });
    }
    if (applied.result.verdict === 'BLOCK') knownInternalVerdict = 'BLOCK';
    return applied.result;
  };

  try {
    // Checkpoint: single model, no cascade
    if (stages.length === 1) {
      const evaluated = await evaluate(stages[0], input.evalInput);
      const soloDiag = readEvaluatorStepDiag(evaluated);
      const verdict = stricterVerdict(evaluated.verdict);
      const result: ItemResult = verdict === evaluated.verdict
        ? evaluated
        : { ...evaluated, verdict };
      if (result.verdict === 'BLOCK') knownInternalVerdict = 'BLOCK';
      return {
        result,
        modelsUsed: [stages[0]],
        budget_ok: true,
        malformedStepFallback: false,
        stepModel: stages[0],
        stepDiagnostics: [{ role: 'solo', model: stages[0], diag: soloDiag }],
        provenanceRetries: [...provenanceRetries],
      };
    }

    // Standard: Nano→Pro cascade
    const cascadeConfig: CascadeConfig = {
      primaryModel: stages[0],
      secondaryModel: stages[1],
      // confirmBlocks: opt-in only (CONFIRM_BLOCKS=1). Default OFF.
      confirmBlocks: process.env.CONFIRM_BLOCKS === '1',
    };

    const cr = await runCascade(input.evalInput, evaluate, cascadeConfig);
    const baseItem = cr.secondary ?? cr.primary;

    if (!baseItem) {
      throw new Error(`[sentinel-cascade] no item result for ${input.evalInput.id}`);
    }

    // Cascade final verdict may be BLOCK even if intermediate steps differed.
    // A provenance retry that returned BLOCK/HOLD is stricter than a cascade
    // HOLD that softened secondary disagreement, and must not be relaxed.
    const verdict = stricterVerdict(cr.verdict);
    if (verdict === 'BLOCK' || cr.verdict === 'BLOCK') {
      knownInternalVerdict = 'BLOCK';
    }

    const cascadeNote =
      `[sentinel-cascade ${cr.reason}: primary=${cr.primary?.verdict ?? 'ERR'}` +
      `${cr.secondary ? `, secondary=${cr.secondary.verdict}` : ''}]`;
    const retryNote = verdict === cr.verdict
      ? ''
      : `\n\n[provenance-retry] fail_closed ${cr.verdict}->${verdict}`;
    const result: ItemResult = {
      ...baseItem,
      verdict,
      verdict_reasoning: `${baseItem.verdict_reasoning}\n\n${cascadeNote}${retryNote}`,
    };

    const modelsUsed: string[] = [stages[0]];
    if (cr.secondaryInvoked && stages[1]) {
      modelsUsed.push(stages[1]);
    }
    // Receipt steps are secondary's only when that result exists. secondaryInvoked
    // stays true when swift was called and threw (secondary_error_fallback).
    const stepModel = cr.secondary ? stages[1] : stages[0];

    const cascadeErrors = cr.errors ?? [];
    return {
      result,
      modelsUsed,
      cascadeReason: cr.reason,
      degradedMode: cr.degradedMode === true,
      budget_ok: true,
      cascadeErrors,
      malformedStepFallback: cascadeErrors.some((e) => e.includes(MALFORMED_NANO_STEP_MARKER)),
      stepModel,
      stepDiagnostics: [
        { role: 'primary', model: stages[0], diag: cr.primary ? readEvaluatorStepDiag(cr.primary) : undefined },
        ...(cr.secondary
          ? [{ role: 'secondary' as const, model: stages[1] ?? 'unknown', diag: readEvaluatorStepDiag(cr.secondary) }]
          : []),
      ],
      provenanceRetries: [...provenanceRetries],
    };
  } catch (err) {
    if (err instanceof EngineBudgetExhaustedError) {
      // Enrich with latest partial knowledge collected in this runner.
      throw new EngineBudgetExhaustedError({
        stage: err.stage || stage,
        elapsedMs: err.elapsedMs,
        budgetMs: err.budgetMs,
        knownInternalVerdict: knownInternalVerdict ?? err.knownInternalVerdict,
        modelsUsed: modelsUsedAcc.length ? modelsUsedAcc : err.modelsUsed,
      });
    }
    // If abort raced a non-budget error, still surface budget if signal aborted.
    if (signal?.aborted) {
      throw new EngineBudgetExhaustedError({
        stage,
        elapsedMs: Date.now() - startedAt,
        budgetMs,
        knownInternalVerdict,
        modelsUsed: modelsUsedAcc,
      });
    }
    throw err;
  }
}
