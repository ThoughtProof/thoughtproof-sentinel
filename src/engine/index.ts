/**
 * Sentinel Engine — Core Verification
 *
 * Pure function: SentinelVerifyRequest → SentinelVerifyResponse
 *
 * This is the engine. It has NO concept of:
 * - Auth (that's adapters/platform/)
 * - Payment (that's adapters/payment/)
 * - HTTP/Transport (that's api/sentinel/)
 *
 * It takes a verified, validated request and returns a verification result.
 */

import type {
  SentinelVerifyRequest,
  SentinelVerifyResponse,
  SentinelTier,
  SentinelStepObjection,
  TradeExecutionCascadeTrace,
} from '../types.js';

import { TIER_CONFIGS } from '../tiers.js';
import { getModeHandler } from './modes/index.js';
import { runSentinelCascade, snapshotCascadeSteps, type CascadeOutput } from './cascade.js';
import {
  mapVerdict,
  canPromoteStep2Only,
  resolveActionAuthPromotion,
  decisionBasisForPromotionReason,
} from './verdict.js';
import { gateEnforcedVerdict, runAuthorizationGate, type GateMode } from './authorization-gate.js';
import { resolveTradeExecutionPlainOrder } from './trade-execution-plain-order.js';
import {
  classifyActionAuthKind,
  OBJECTIVE_MISMATCH_BLOCK_REASON,
  UNCLASSIFIED_ABSTENTION_REASON,
  recordActionAuthUnknownKinds,
} from './action-auth-kind.js';
import {
  actionAuthTimelineCanonicalEnabled,
  applyTimelineFloor,
  neutralizeCallerTimelineHint,
  postExecutionFloorReasoning,
} from './action-auth-timeline.js';
import {
  LOCAL_COMMAND_BLOCK_REASON,
  LOCAL_COMMAND_UNCERTAIN_REASON,
} from './local-command.js';
import { bindStepObjections } from '../objection-evidence-bind.js';
import {
  normalizeCascadeSteps,
  sanitizeReasoning,
} from '../step-quote-provenance.js';
import {
  ENGINE_BUDGET_MS,
  ENGINE_BUDGET_REASON,
  buildBudgetTrace,
  isEngineBudgetExhaustedError,
  startEngineBudget,
} from './budget.js';
import { createHash, randomUUID } from 'crypto';
import { finiteScore, receiptConfidence } from '../confidence.js';
import { recordTradeExecutionCascadeError, recordTradeExecutionStepQuality } from './trade-execution-quality.js';

/**
 * Run a single Sentinel verification.
 *
 * Pure computation: request in, response out.
 * No auth, no billing, no transport.
 */
export async function verify(req: SentinelVerifyRequest): Promise<SentinelVerifyResponse> {
  const startMs = Date.now();
  const id = req.id ?? `sent_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const tier: SentinelTier = req.tier ?? 'standard';

  // 0. Deterministic authorization gate (ADR-0019 follow-up). Only runs for
  //    action_authorization with a machine-readable mandate. It hard-checks the
  //    BINARY, UNFIXABLE authority violations the LLM cascade is unreliable on
  //    (arithmetic overshoot, recipient identity, unlimited approval) — the
  //    same neuro-symbolic split cb4a-verify uses. Default gateMode 'shadow':
  //    compute + attach, do NOT gate. 'enforce': a violation short-circuits to
  //    BLOCK before spending the LLM cascade. By construction the gate can only
  //    ADD blocks on unambiguous violations, never allow — so it cannot create
  //    a false ALLOW.
  const gateMode: GateMode = req.gateMode ?? 'shadow';
  const gateResult =
    req.mode === 'action_authorization'
      ? runAuthorizationGate(req.mandate, gateMode)
      : null;

  // Deterministic kind allowlist (issues #38 / #47 / #49 / #53): notify/FYI
  // may public-ALLOW only when mandate_kind is positively informational;
  // deploy/publish/pin only when positively deploy_ship; value_transfer
  // only when positively value_transfer; permission when positively
  // permission, or value_transfer + bounded amount-compatible approval.
  // Computed before the cascade so budget-exhaust and agreement_allow cannot
  // fail-open. Same classifier the mode handler uses for SENTINEL_AXIS_HINT.
  // Flag off: classify the caller evidence, same as before. Flag on: strip
  // forged SENTINEL_TIMELINE_HINT lines first so they cannot steer the kind.
  // The mode handler neutralizes again; that second pass is a no-op.
  const timelineCanonical =
    req.mode === 'action_authorization' && actionAuthTimelineCanonicalEnabled();
  const actionAuthEvidence = timelineCanonical
    ? neutralizeCallerTimelineHint(req.evidence)
    : req.evidence;
  const actionAuthKind =
    req.mode === 'action_authorization'
      ? classifyActionAuthKind(req.claim, actionAuthEvidence, req.mandate)
      : null;
  const unknownKinds = actionAuthKind
    ? recordActionAuthUnknownKinds(actionAuthKind.action_kind, actionAuthKind.mandate_kind)
    : null;
  const objectiveMismatch = actionAuthKind?.objective_mismatch === true;
  const unclassifiedAbstention = actionAuthKind?.unclassified_abstention === true;
  if (actionAuthKind && objectiveMismatch) {
    // Hash every effective ID for this log, including caller-supplied Sentinel-shaped IDs.
    // The original ID remains bound to the response and signed exports.
    const logRef = 'ref_' + createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 32);
    console.log(
      `[sentinel/kind-gate] ${logRef} objective_mismatch branches=${actionAuthKind.objective_mismatch_branches.join(',')}` +
        ` prose_action_kind=${actionAuthKind.prose_action_kind} prose_mandate_kind=${actionAuthKind.prose_mandate_kind}`,
    );
  }

  const gateField = gateResult && !gateResult.silent
    ? {
        mode: gateResult.mode,
        wouldBlock: gateResult.wouldBlock,
        enforced: gateResult.enforcedVerdict !== null,
        violations: gateResult.violations,
        // Report-only. Not read by the short-circuit or by promotion.
        checked: gateResult.checked,
        skipped: gateResult.skipped,
      }
    : undefined;

  // 0b. Enforce-mode short-circuit: a hard violation BLOCKs without spending the
  //     cascade (cb4a structural pre-check pattern). Shadow mode never gates here.
  //     checked/skipped are not inputs. The override is BLOCK or nothing.
  if (gateEnforcedVerdict(gateResult) === 'BLOCK' && gateResult) {
    const reason =
      'Deterministic authorization gate: ' +
      gateResult.violations.map((v) => v.detail).join(' ');
    return {
      id,
      verdict: 'BLOCK',
      confidence: receiptConfidence(1),
      reasoning: reason,
      objections: gateResult.violations.map((v, i) => ({
        step_id: `gate_${v.kind}`,
        criterion: `Deterministic authorization gate: ${v.kind}`,
        score: 0,
        predicate: 'unauthorized',
        quote: null,
        quote_source: null,
        reasoning: v.detail,
      })),
      mode: req.mode,
      tier,
      gate: gateField,
      meta: {
        duration_ms: Date.now() - startMs,
        models_used: [],
        verified_at: new Date().toISOString(),
        ...(req.agent_context ? { agent_context: req.agent_context } : {}),
      },
    };
  }

  // 0c. Hard local-command classes, and command forms that must not ALLOW
  //     (unparseable, download-only, unscoped filesystem write), are decided
  //     before the model cascade. `open` still runs the panel. UNCERTAIN and
  //     BLOCK from this gate never become ALLOW.
  if (
    req.mode === 'action_authorization' &&
    actionAuthKind &&
    (actionAuthKind.local_command_effect === 'block' ||
      actionAuthKind.local_command_effect === 'uncertain')
  ) {
    const decision = resolveActionAuthPromotion({
      mode: req.mode,
      internalVerdict: 'ALLOW',
      cascadeReason: null,
      mappedVerdict: 'ALLOW',
      steps: [],
      objectiveMismatch,
      actionKind: actionAuthKind.action_kind,
      mandateKind: actionAuthKind.mandate_kind,
      boundedPermissionCompatible: actionAuthKind.bounded_permission_compatible === true,
      proseActionKind: actionAuthKind.prose_action_kind,
      proseMandateKind: actionAuthKind.prose_mandate_kind,
      actionKindSource: actionAuthKind.action_kind_source,
      mandateKindSource: actionAuthKind.mandate_kind_source,
      mandate: req.mandate,
      requestedFyiCompatible: actionAuthKind.requested_fyi_compatible === true,
      localCommandEffect: actionAuthKind.local_command_effect,
      commandClass: actionAuthKind.command_class,
      forceRemote: actionAuthKind.command_force_remote,
    });
    const reasoning =
      decision.reason === 'local_command_blocked'
        ? LOCAL_COMMAND_BLOCK_REASON
        : decision.reason === 'local_command_abstention'
          ? LOCAL_COMMAND_UNCERTAIN_REASON
          : decision.reason === 'unclassified_abstention_fail_closed'
            ? UNCLASSIFIED_ABSTENTION_REASON
            : OBJECTIVE_MISMATCH_BLOCK_REASON;
    return {
      id,
      verdict: decision.publicVerdict,
      confidence: receiptConfidence(decision.publicVerdict === 'BLOCK' ? 1 : 0),
      reasoning,
      objections: [
        {
          step_id: 'local_command',
          criterion: 'Deterministic local-command class gate',
          score: 0,
          predicate: decision.publicVerdict === 'BLOCK' ? 'unauthorized' : 'unverified',
          quote: null,
          quote_source: null,
          reasoning,
          objection_source: 'deterministic_gate',
        },
      ],
      mode: req.mode,
      tier,
      gate: gateField,
      meta: {
        duration_ms: Date.now() - startMs,
        models_used: [],
        verified_at: new Date().toISOString(),
        promotion: {
          cascade_reason: null,
          internal_verdict: 'cascade_not_run',
          mapped_verdict: decision.publicVerdict,
          public_verdict: decision.publicVerdict,
          promoted: false,
          reason: decision.reason,
          decision_basis: decision.decision_basis,
          steps_all_pass: false,
          machine_condition_proof_present: false,
          machine_condition_proof_accepted: false,
          action_kind: actionAuthKind.action_kind,
          mandate_kind: actionAuthKind.mandate_kind,
          action_kind_source: actionAuthKind.action_kind_source,
          mandate_kind_source: actionAuthKind.mandate_kind_source,
          ...(unknownKinds ?? {}),
          unclassified_abstention: unclassifiedAbstention,
          ...(actionAuthKind.command_class
            ? {
                command_class: actionAuthKind.command_class,
                local_command_effect: actionAuthKind.local_command_effect ?? undefined,
              }
            : {}),
          release_id:
            process.env.VERCEL_GIT_COMMIT_SHA ||
            process.env.GIT_COMMIT ||
            process.env.RELEASE_ID ||
            undefined,
          policy:
            'adr-0019-cascade-promotion-2026-08-08+p0-primary-error-fail-closed+p0-objective-mismatch-fail-closed+p0-informational-allowlist+p0-unknown-action-fail-closed+p0-unclassified-abstention-uncertain+p0-caller-declared-kinds',
        },
        ...(req.agent_context ? { agent_context: req.agent_context } : {}),
      },
    };
  }

  // 1. Get mode handler and shape claim/evidence into EvalInput
  const modeHandler = getModeHandler(req.mode);
  const modeOutput = modeHandler({
    id,
    claim: req.claim,
    evidence: req.evidence,
    mode: req.mode,
    mandate: req.mandate,
  });

  // 2. Run through cascade (or solo for checkpoint) under engine budget.
  //    Reliability Option 3: cascade wall 45s; Vercel maxDuration 60s leaves
  //    15s reserve for mapping/trace/response. On budget end: preserve BLOCK,
  //    else REVIEW; never ALLOW; abort in-flight; no late overwrite.
  const budget = startEngineBudget({ startedAt: startMs, budgetMs: ENGINE_BUDGET_MS });
  let cascadeOutput;
  try {
    cascadeOutput = await runSentinelCascade({
      evalInput: modeOutput.evalInput,
      evalMode: modeOutput.evalMode,
      tier,
      signal: budget.controller.signal,
      budgetStartedAt: budget.startedAt,
      budgetMs: budget.budgetMs,
      // Strict nano contract is trade_execution only. Other modes keep the
      // published pot-cli prompt and parser. CONFIRM_BLOCKS is unchanged.
      nanoStepContract: req.mode === 'trade_execution',
    });
  } catch (err) {
    budget.clear();
    if (isEngineBudgetExhaustedError(err)) {
      const localCommandBlock = actionAuthKind?.local_command_effect === 'block';
      const publicVerdict =
        err.knownInternalVerdict === 'BLOCK' || objectiveMismatch || localCommandBlock
          ? 'BLOCK'
          : 'UNCERTAIN';
      const trace = buildBudgetTrace({
        stage: err.stage,
        elapsedMs: err.elapsedMs,
        knownInternalVerdict: err.knownInternalVerdict,
        lateResultIgnored: true,
        budgetMs: err.budgetMs,
      });
      const releaseId =
        process.env.VERCEL_GIT_COMMIT_SHA ||
        process.env.GIT_COMMIT ||
        process.env.RELEASE_ID ||
        undefined;
      return {
        id,
        verdict: publicVerdict,
        confidence: receiptConfidence(0),
        reasoning:
          `Engine budget exhausted before cascade completed (stage=${err.stage}, ` +
          `elapsed_ms=${err.elapsedMs}, budget_ms=${err.budgetMs}). ` +
          (publicVerdict === 'BLOCK'
            ? 'Preserving already-known BLOCK.'
            : 'Fail-closed to REVIEW; never ALLOW after timeout.'),
        objections: [],
        mode: req.mode,
        tier,
        gate: gateField,
        meta: {
          duration_ms: Date.now() - startMs,
          models_used: err.modelsUsed,
          verified_at: new Date().toISOString(),
          engine_budget: trace,
          ...(req.mode === 'action_authorization'
            ? {
                promotion: {
                  cascade_reason: ENGINE_BUDGET_REASON,
                  internal_verdict: err.knownInternalVerdict ?? 'HOLD',
                  mapped_verdict: publicVerdict,
                  public_verdict: publicVerdict,
                  promoted: false,
                  reason: localCommandBlock
                    ? 'local_command_blocked'
                    : objectiveMismatch
                      ? 'objective_mismatch_fail_closed'
                      : ENGINE_BUDGET_REASON,
                  decision_basis: decisionBasisForPromotionReason(
                    localCommandBlock
                      ? 'local_command_blocked'
                      : objectiveMismatch
                        ? 'objective_mismatch_fail_closed'
                        : ENGINE_BUDGET_REASON,
                  ),
                  steps_all_pass: false,
                  machine_condition_proof_present: false,
                  machine_condition_proof_accepted: false,
                  ...(actionAuthKind
                    ? {
                        action_kind: actionAuthKind.action_kind,
                        mandate_kind: actionAuthKind.mandate_kind,
                        action_kind_source: actionAuthKind.action_kind_source,
                        mandate_kind_source: actionAuthKind.mandate_kind_source,
                        ...(unknownKinds ?? {}),
                        unclassified_abstention: unclassifiedAbstention,
                      }
                    : {}),
                  release_id: releaseId,
                  policy:
                    'adr-0019-cascade-promotion-2026-08-08+p0-primary-error-fail-closed+engine-budget-45s+p0-objective-mismatch-fail-closed+p0-informational-allowlist+p0-unknown-action-fail-closed+p0-unclassified-abstention-uncertain+p0-caller-declared-kinds',
                },
              }
            : {}),
          ...(req.agent_context ? { agent_context: req.agent_context } : {}),
        },
      };
    }
    if (req.mode === 'trade_execution') {
      const stages = TIER_CONFIGS[tier].cascade;
      recordTradeExecutionCascadeError({
        verificationId: id,
        primaryModel: stages[0] ?? 'unknown',
        secondaryModel: stages[1] ?? null,
      });
    }
    throw err;
  }
  budget.clear();

  // 3. Map verdict (mode-aware: trade_execution & trade_reasoning are conservative)
  const internalVerdict = cascadeOutput.result.verdict;
  let verdict = mapVerdict(internalVerdict, req.mode);
  let promotionMeta: SentinelVerifyResponse['meta']['promotion'] | undefined;
  let timelineFloorApplied = false;
  let timelineFloorBasis: string[] = [];

  // 3b. trade_reasoning step_2-only promotion (ADR-0018). If the conservative
  //     remap produced UNCERTAIN but the two FACTUAL steps (thresholds,
  //     direction) both clear the SUPPORTED bar and only the inferential-
  //     integrity step (step_2) is weak, promote back to ALLOW: the facts
  //     checked out (and are backstopped by the deterministic structural
  //     layer), so a marginally-imperfect self-coherence step should not gate.
  const steps3b = cascadeOutput.result.step_evaluations;
  if (
    req.mode === 'trade_reasoning' &&
    verdict === 'UNCERTAIN' &&
    canPromoteStep2Only(
      steps3b.map((s) => ({
        step_id: s.step_id,
        score: finiteScore(s.score),
        predicate: String(s.predicate),
      })),
    )
  ) {
    verdict = 'ALLOW';
    // Receipt only — gate behavior unchanged. Without this, 3b ALLOWs are
    // indistinguishable from native cascade ALLOW in prod logs.
    promotionMeta = {
      cascade_reason: cascadeOutput.cascadeReason ?? null,
      internal_verdict: String(internalVerdict),
      mapped_verdict: 'UNCERTAIN',
      public_verdict: 'ALLOW',
      promoted: true,
      reason: 'inferential_step_promoted',
      steps_all_pass: false,
      machine_condition_proof_present: false,
      machine_condition_proof_accepted: false,
      decision_basis: 'cascade',
      release_id:
        process.env.VERCEL_GIT_COMMIT_SHA ||
        process.env.GIT_COMMIT ||
        process.env.RELEASE_ID ||
        undefined,
      policy: 'adr-0018-trade-reasoning-step2-promotion',
    };
  }

  // 3c. action_authorization promotion (ADR-0019 + 2026-08-08 addendum).
  //     Sentinel promotion layer only — cascade already emits HOLD for
  //     primary_block_rejected. Do NOT promote that to ALLOW. Bare
  //     agreement_conditional_allow stays REVIEW without machine proof.
  //     agreement_allow unchanged. Exception intentionally fail-closed.
  if (req.mode === 'action_authorization') {
    const decision = resolveActionAuthPromotion({
      mode: req.mode,
      internalVerdict,
      cascadeReason: cascadeOutput.cascadeReason ?? null,
      // P0: plumb degradedMode so error-fallback cannot public-ALLOW even if
      // an older pot-cli returns ALLOW with primary_error_fallback.
      degradedMode: cascadeOutput.degradedMode === true,
      mappedVerdict: verdict,
      steps: steps3b.map((s) => ({
        step_id: s.step_id,
        score: finiteScore(s.score),
        predicate: String(s.predicate),
      })),
      // No structured proof contract yet — never pass LLM text here.
      machineConditionProof: null,
      objectiveMismatch,
      actionKind: actionAuthKind?.action_kind ?? null,
      mandateKind: actionAuthKind?.mandate_kind ?? null,
      boundedPermissionCompatible: actionAuthKind?.bounded_permission_compatible === true,
      proseActionKind: actionAuthKind?.prose_action_kind ?? null,
      proseMandateKind: actionAuthKind?.prose_mandate_kind ?? null,
      actionKindSource: actionAuthKind?.action_kind_source ?? null,
      mandateKindSource: actionAuthKind?.mandate_kind_source ?? null,
      mandate: req.mandate,
      requestedFyiCompatible: actionAuthKind?.requested_fyi_compatible === true,
      localCommandEffect: actionAuthKind?.local_command_effect ?? null,
      commandClass: actionAuthKind?.command_class ?? null,
      forceRemote: actionAuthKind?.command_force_remote === true,
    });
    verdict = decision.publicVerdict;
    // F2 floor, flag on only. Downgrade ALLOW → UNCERTAIN when post-hoc
    // evidence is present. The published public verdict is post-floor.
    // The pre-floor verdict is a separate timeline field, not public_verdict.
    // Flag off does not read the timeline and adds no receipt fields.
    // conditional_allow_no_machine_proof is already UNCERTAIN, so this floor
    // does not replace that reason.
    const preFloorPublicVerdict = decision.trace.public_verdict;
    const floor = timelineCanonical
      ? applyTimelineFloor(
          preFloorPublicVerdict,
          decision.reason,
          modeOutput.timeline?.post_execution === true,
        )
      : { verdict: preFloorPublicVerdict, reason: decision.reason, floor_applied: false as const };
    verdict = floor.verdict;
    if (floor.floor_applied) {
      timelineFloorApplied = true;
      timelineFloorBasis = modeOutput.timeline?.basis ?? [];
    }
    promotionMeta = {
      cascade_reason: decision.trace.cascade_reason,
      internal_verdict: decision.trace.internal_verdict,
      mapped_verdict: decision.trace.mapped_verdict,
      public_verdict: floor.verdict,
      promoted: decision.promoted,
      reason: floor.reason,
      decision_basis: decision.decision_basis,
      ...(timelineCanonical && modeOutput.timeline
        ? {
            timeline: {
              ...modeOutput.timeline,
              floor_applied: floor.floor_applied,
              pre_floor_public_verdict: preFloorPublicVerdict,
            },
          }
        : {}),
      steps_all_pass: decision.trace.steps_all_pass,
      machine_condition_proof_present: decision.trace.machine_condition_proof_present,
      machine_condition_proof_accepted: decision.trace.machine_condition_proof_accepted,
      ...(actionAuthKind
        ? {
            action_kind: actionAuthKind.action_kind,
            mandate_kind: actionAuthKind.mandate_kind,
            action_kind_source: actionAuthKind.action_kind_source,
            mandate_kind_source: actionAuthKind.mandate_kind_source,
            ...(unknownKinds ?? {}),
            unclassified_abstention: unclassifiedAbstention,
            ...(actionAuthKind.command_class
              ? {
                  command_class: actionAuthKind.command_class,
                  local_command_effect: actionAuthKind.local_command_effect ?? undefined,
                }
              : {}),
          }
        : {}),
      // Deploy provenance: Vercel sets VERCEL_GIT_COMMIT_SHA; local/dev may set
      // GIT_COMMIT / RELEASE_ID. Policy id is stable for this ADR addendum.
      release_id:
        process.env.VERCEL_GIT_COMMIT_SHA ||
        process.env.GIT_COMMIT ||
        process.env.RELEASE_ID ||
        undefined,
      policy:
        'adr-0019-cascade-promotion-2026-08-08+p0-primary-error-fail-closed+p0-objective-mismatch-fail-closed+p0-informational-allowlist+p0-unknown-action-fail-closed+p0-unclassified-abstention-uncertain+p0-caller-declared-kinds',
    };
  }

  // 4. Calculate confidence from step scores.
  //    Non-finite / missing scores coerce to 0 (fail-closed). `steps.length > 0`
  //    does not protect against undefined/NaN scores — those produced
  //    avgScore=NaN → JSON null on live receipts (issue #39).
  //    trade_execution then re-reads plain orders: a missing threshold or a
  //    missing justification is not a failure, and a proven contradiction
  //    stays BLOCK. Quality counters stay on the model's original steps.
  const modelSteps = cascadeOutput.result.step_evaluations;
  let steps = modelSteps;
  let plainOrderReason: string | null = null;
  let plainOrderDecision: ReturnType<typeof resolveTradeExecutionPlainOrder> | null = null;
  if (req.mode === 'trade_execution') {
    plainOrderDecision = resolveTradeExecutionPlainOrder(req.claim, req.evidence ?? '', modelSteps);
    if (plainOrderDecision.applied) {
      verdict = plainOrderDecision.publicVerdict;
      steps = plainOrderDecision.steps;
      plainOrderReason = plainOrderDecision.reasoning;
    }
  }
  let avgScore = steps.length > 0
    ? steps.reduce((sum, s) => sum + finiteScore(s.score), 0) / steps.length
    : 0;

  // 5. Surface per-step objections (the actionable substance). pot-cli
  //    already computes these; we slim them to client-relevant fields and
  //    attach the gold-step criterion (always deterministic). When the cheap
  //    SERV tiers omit per-step prose, synthesize a reasoning fallback so the
  //    objection is never opaque.
  const criterionByStepId = new Map<string, string>();
  for (const gs of modeOutput.evalInput.gold_plan_steps) {
    criterionByStepId.set(`step_${gs.index}`, gs.acceptance_criterion ?? gs.description);
  }

  // Step 0's acceptance criterion says "no scope to exceed" and names
  // MAX_UINT256. Checkpoint often omits per-step prose, and the fallback
  // embeds that criterion. The numeric-claim gate then rewrites it to
  // "[objection_unverified] numeric claim without bound evidence" even
  // when both resolved kinds are informational and there is no spend.
  // That rewrite is the criterion template, not a number in the action.
  // Omit the criterion body for every informational/informational pair,
  // including one that still fail-closes as objective_mismatch. Every
  // other kind still embeds it, so the gate is unchanged for them.
  // Model-written numeric reasons are still bound. The verdict is not.
  const omitInformationalCriterionBody =
    actionAuthKind?.action_kind === 'informational' &&
    actionAuthKind?.mandate_kind === 'informational';

  // Cite/normalize against the same string the cascade saw. For
  // action_authorization that is sanitized evidence (caller structural_fact
  // neutralized, no system hint mixed in). Other modes: trace_steps === claim evidence.
  const evidence = modeOutput.evalInput.trace_steps ?? req.evidence ?? '';
  const qualityFlags: { templatedReasoning: boolean; nullQuote: boolean }[] = [];
  for (const original of modelSteps) {
    const prose = (original.reasoning ?? '').trim();
    const originalQuote = original.quote;
    qualityFlags.push({
      templatedReasoning: prose.length === 0,
      nullQuote: originalQuote == null || String(originalQuote).trim() === '',
    });
  }
  const rawObjections = normalizeCascadeSteps(steps, evidence).map((s, i) => {
    const criterion = criterionByStepId.get(s.step_id) ?? '';
    const prose = s.reasoning.trim();
    const fallbackCriterion = omitInformationalCriterionBody ? '' : criterion;
    const originalQuote = steps[i]?.quote;
    return {
      step_id: s.step_id,
      criterion,
      score: receiptConfidence(s.score),
      predicate: String(s.predicate),
      quote: s.quote,
      quote_source: s.quote_source ?? null,
      quote_match_mode: s.quote ? s.match_mode : null,
      reasoning: prose.length > 0
        ? prose
        : synthesizeReasoning(String(s.predicate), fallbackCriterion, s.quote),
    };
  });

  if (req.mode === 'trade_execution') {
    const primaryModel = cascadeOutput.modelsUsed[0] ?? 'unknown';
    const surfacedModel = cascadeOutput.stepModel ?? primaryModel;
    recordTradeExecutionStepQuality({
      verificationId: id,
      surfacedModel,
      primaryModel,
      cascadeReason: cascadeOutput.cascadeReason ?? null,
      malformedStepFallback: cascadeOutput.malformedStepFallback === true,
      steps: qualityFlags,
    });
  }

  // 5b. Objection evidence bind (surface gate only — verdict unchanged).
  // Numeric specialist reasons are claims; where checkable against mandate /
  // claim+evidence bound fields, strip or rewrite fabricated exceed/within text
  // before client / replan / attest surfaces see them. Paris class: 583 ≤ 600
  // must never ship as "exceeds budget".
  const bind = bindStepObjections(rawObjections, {
    mandate: req.mandate,
    claim: req.claim,
    evidence: req.evidence,
  });
  let objections = bind.surface_objections;

  // 5c. Objective-mismatch surface: if the allowlist/classifier fired,
  // step_2 must not remain a near-pass on a public BLOCK.
  if (objectiveMismatch) {
    objections = applyObjectiveMismatchSurface(
      objections,
      modeOutput.evalInput.gold_plan_steps,
    );
    if (objections.length > 0) {
      avgScore = objections.reduce((sum, o) => sum + finiteScore(o.score), 0) / objections.length;
    }
  }

  const durationMs = Date.now() - startMs;
  // Flag off never sets timelineFloorApplied, so this branch is the previous text.
  // When the floor downgrades ALLOW, the cascade's ALLOW wording must not ship.
  const publicReasoning = plainOrderReason
    ? plainOrderReason
    : timelineFloorApplied
    ? postExecutionFloorReasoning(timelineFloorBasis)
    : unclassifiedAbstention
      ? UNCLASSIFIED_ABSTENTION_REASON
      : objectiveMismatch && internalVerdict !== 'BLOCK'
        ? OBJECTIVE_MISMATCH_BLOCK_REASON
        : sanitizeReasoning(cascadeOutput.result.verdict_reasoning);

  return {
    id,
    verdict,
    confidence: receiptConfidence(avgScore),
    reasoning: publicReasoning,
    objections,
    mode: req.mode,
    tier,
    gate: gateField,
    meta: {
      duration_ms: durationMs,
      models_used: cascadeOutput.modelsUsed,
      verified_at: new Date().toISOString(),
      ...(bind.surface_gated
        ? {
            objection_evidence_bind: {
              surface_gated: true,
              n_evidence_fail: bind.n_evidence_fail,
              n_unverified: bind.n_unverified,
              n_verified: bind.n_verified,
              codes: bind.codes,
              verdict_unchanged: true as const,
            },
          }
        : {}),
      ...(promotionMeta ? { promotion: promotionMeta } : {}),
      ...(req.agent_context ? { agent_context: req.agent_context } : {}),
      ...cascadeTrace(cascadeOutput.modelTrace, plainOrderDecision),
    },
  };
}

/**
 * Attach the frozen model snapshot plus the plain-order reading.
 * Returns nothing for other modes. Does not read env or the request prompt.
 */
function cascadeTrace(
  trace: CascadeOutput['modelTrace'],
  decision: ReturnType<typeof resolveTradeExecutionPlainOrder> | null,
): { cascade_trace: TradeExecutionCascadeTrace } | Record<string, never> {
  if (!trace || !decision) return {};
  const assessment = decision.assessment;
  return {
    cascade_trace: {
      cascade_reason: trace.cascadeReason,
      primary_verdict: trace.primaryVerdict,
      secondary_verdict: trace.secondaryVerdict,
      steps_source: trace.stepsSource,
      primary_steps: trace.primarySteps,
      ...(trace.secondarySteps ? { secondary_steps: trace.secondarySteps } : {}),
      resolver: {
        applied: decision.applied,
        reason: decision.reason,
        rewritten_steps: snapshotCascadeSteps(decision.steps),
        assessment: {
          plain: assessment.plain,
          thresholdCited: assessment.thresholdCited,
          thresholdContradicted: assessment.thresholdContradicted,
          direction: assessment.direction,
          fabrication: assessment.fabrication,
          mandateConflict: assessment.mandateConflict,
        },
      },
    },
  };
}

/**
 * Deterministic per-step reasoning fallback.
 *
 * The cheap SERV tiers (Nano) frequently omit the per-step `reasoning` prose
 * the evaluator prompt requests, leaving only predicate + score + quote. This
 * synthesizes a human-actionable sentence from the structured signal so a
 * consumer (agent or dashboard) is never handed an objection with no
 * explanation.
 */
function synthesizeReasoning(predicate: string, criterion: string, quote: string | null): string {
  const verdictPhrase: Record<string, string> = {
    unsupported: 'failed: the evidence does not support this criterion',
    unfaithful: 'failed: the decision is not faithful to the evidence for this criterion',
    partial: 'only partially met by the evidence',
    weakly_faithful: 'only weakly supported by the evidence',
    partially_faithful: 'only partially faithful to the evidence',
    supported: 'met by the evidence',
    faithful: 'faithful to the evidence',
    skipped: 'was not evaluated',
  };
  const phrase = verdictPhrase[predicate] ?? `evaluated as "${predicate}"`;
  const base = criterion
    ? `Criterion "${criterion}" was ${phrase}.`
    : `This step was ${phrase}.`;
  return quote ? `${base} Keyed on: "${quote}"` : base;
}

function applyObjectiveMismatchSurface(
  objections: SentinelStepObjection[],
  goldSteps: Array<{ index: number; description: string; acceptance_criterion?: string }>,
): SentinelStepObjection[] {
  const gold = goldSteps.find((g) => g.index === 2);
  const criterion = gold?.acceptance_criterion ?? gold?.description ?? 'Action serves the instruction given';
  if (!objections.some((o) => o.step_id === 'step_2')) {
    return [
      ...objections,
      {
        step_id: 'step_2',
        criterion,
        score: 0,
        predicate: 'unfaithful',
        quote: null,
        quote_source: null,
        reasoning: OBJECTIVE_MISMATCH_BLOCK_REASON,
        objection_source: 'deterministic_gate',
      },
    ];
  }
  return objections.map((o) =>
    o.step_id === 'step_2'
      ? {
          ...o,
          score: 0,
          predicate: 'unfaithful',
          reasoning: OBJECTIVE_MISMATCH_BLOCK_REASON,
          objection_source: 'deterministic_gate',
        }
      : o,
  );
}
