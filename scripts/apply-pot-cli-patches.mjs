/**
 * Apply the Sentinel vendored pot-cli 0.8.13 patch after npm install.
 *
 * The npm pin stays pot-cli@0.8.13. This does not publish a fork and does
 * not change coerceQuote. Re-running is a no-op once the markers are present.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkgRoot = join(root, 'node_modules', 'pot-cli');
const evaluator = join(pkgRoot, 'dist', 'plan', 'graded-support-evaluator.js');
const evaluatorDts = join(pkgRoot, 'dist', 'plan', 'graded-support-evaluator.d.ts');
const contractSrc = join(root, 'vendor', 'pot-cli-0.8.13', 'nano-step-contract.js');
const contractDest = join(pkgRoot, 'dist', 'plan', 'nano-step-contract.js');
const snippetPath = join(root, 'vendor', 'pot-cli-0.8.13', 'evaluate-steps-with-llm.snippet.js');

if (!existsSync(evaluator)) {
  console.error('[apply-pot-cli-patches] pot-cli dist is not installed; skipping');
  process.exit(0);
}

const installed = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
if (installed.version !== '0.8.13') {
  console.error(`[apply-pot-cli-patches] expected pot-cli 0.8.13, found ${installed.version}`);
  process.exit(1);
}

copyFileSync(contractSrc, contractDest);

let js = readFileSync(evaluator, 'utf8');
const importAnchor = "import { detectMode5 } from './probes/mode5-truncation-detection.js';";
const importPatched =
  importAnchor +
  "\nimport { isNanoModel, NANO_STRICT_OUTPUT_SUFFIX, normalizeNanoStepArray, MalformedNanoStepError } from './nano-step-contract.js';";
if (!js.includes("from './nano-step-contract.js'")) {
  if (!js.includes(importAnchor)) {
    console.error('[apply-pot-cli-patches] import anchor missing');
    process.exit(1);
  }
  js = js.replace(importAnchor, importPatched);
}

const callAnchor =
  'const rawEvals = await evaluateStepsWithLLM(item, stepsForTier2, model, options.maxTokens ?? 4096, mode);';
const callPatched =
  'const rawEvals = await evaluateStepsWithLLM(item, stepsForTier2, model, options.maxTokens ?? 4096, mode, options.nanoStepContract === true);';
if (!js.includes('options.nanoStepContract === true')) {
  if (!js.includes(callAnchor)) {
    console.error('[apply-pot-cli-patches] evaluateStepsWithLLM call anchor missing');
    process.exit(1);
  }
  js = js.replace(callAnchor, callPatched);
}

if (!js.includes('normalizeNanoStepArray(first.data, expectedIds)')) {
  const start = js.indexOf('async function evaluateStepsWithLLM(');
  const end = js.indexOf('// ─── Tier-1 result → StepEvaluation converter');
  if (start < 0 || end < 0 || end < start) {
    console.error('[apply-pot-cli-patches] evaluateStepsWithLLM anchors missing');
    process.exit(1);
  }
  const snippet = readFileSync(snippetPath, 'utf8').trimEnd() + '\n';
  js = js.slice(0, start) + snippet + '\n' + js.slice(end);
}

// Tier-1 citation fix (tier1-citation-fix): the provenance skip for
// Tier-1 results is structural. Upstream 0.8.13 skipped the citation check for
// any step whose reasoning starts with `[TIER1`, which is model text. The
// exemption is now a module-private WeakMap entry that only tier1ToStepEval
// adds, for the step it fast-rejected. Compiled output of the pot-cli source
// change (local commit 85887be on v0.8.13; not upstream yet).
const tier1FnAnchor = `function tier1ToStepEval(t1, goldStep) {
    // Only unsupported results are Tier-1 final
    // Supported results should have been routed to Tier 2 (see routing logic below)
    return {
        step_id: t1.stepId,
        score: 0.0,
        tier: 'none',
        quote: null,
        quote_location: { line_start: null, line_end: null, char_offset_start: null, char_offset_end: null, turn: null },
        quote_to_criterion_mapping: null,
        reasoning: \`[TIER1 \${t1.backendUsed}] confidence=\${t1.confidence.toFixed(3)} — confidently unsupported, skipped Tier 2\`,
        abstain_if_uncertain: false,
        predicate: 'unsupported',
    };
}
`;
const tier1FnPatched = `function tier1ToStepEval(t1, goldStep) {
    // Only unsupported results are Tier-1 final
    // Supported results should have been routed to Tier 2 (see routing logic below)
    const ev = {
        step_id: t1.stepId,
        score: 0.0,
        tier: 'none',
        quote: null,
        quote_location: { line_start: null, line_end: null, char_offset_start: null, char_offset_end: null, turn: null },
        quote_to_criterion_mapping: null,
        reasoning: \`[TIER1 \${t1.backendUsed}] confidence=\${t1.confidence.toFixed(3)} — confidently unsupported, skipped Tier 2\`,
        abstain_if_uncertain: false,
        predicate: 'unsupported',
    };
    // The provenance exemption is granted here, by the Tier-1 code path, only
    // after its own fast reject and only for the step it screened.
    if (t1.routing === 'tier1_unsupported' && \`step_\${goldStep.index}\` === t1.stepId) {
        tier1VerifiedEvals.set(ev, t1.stepId);
    }
    return ev;
}
// ─── Tier-1 provenance exemption (structural) ───────────────────────────────
/**
 * Exempt results, keyed by object identity. Only tier1ToStepEval adds
 * entries. A model step cannot get here through its reasoning text, a spread
 * or JSON copy, or any field it sets: unclear origin means the regular check.
 */
const tier1VerifiedEvals = new WeakMap();
/** Policy id for the exemption below (lets hosts assert the loaded build). */
export const TIER1_PROVENANCE_EXEMPTION = 'tier1-verified-only.v1';
/**
 * True only for the exact object tier1ToStepEval produced for this step, and
 * only while it still carries the Tier-1 reject (unsupported, 0, no quote).
 * Reasoning text is never consulted.
 */
export function isTier1VerifiedStep(ev) {
    if (ev === null || typeof ev !== 'object')
        return false;
    const verifiedFor = tier1VerifiedEvals.get(ev);
    return verifiedFor !== undefined
        && verifiedFor === ev.step_id
        && ev.predicate === 'unsupported'
        && ev.score === 0
        && ev.quote === null;
}
`;
const tier1MergeAnchor = `        mergedEvals.push(t2 ?? t1 ?? {`;
const tier1MergePatched = `        // A Tier-1 fast reject keeps its result. A model eval for a step that was
        // not sent to Tier 2 must not replace it.
        mergedEvals.push((t1 && isTier1VerifiedStep(t1) ? t1 : undefined) ?? t2 ?? t1 ?? {`;
const tier1SkipAnchor = `        // Skip provenance for Tier-1 results (no quotes to check)
        if (ev.reasoning?.startsWith('[TIER1'))
            return ev;`;
const tier1SkipPatched = `        // Skip provenance only for a structurally verified Tier-1 reject (no
        // quotes to check). Every model step gets the regular check, whatever its
        // reasoning says (a \`[TIER1\` prefix is just text).
        if (isTier1VerifiedStep(ev))
            return ev;`;
if (!js.includes('export function isTier1VerifiedStep(ev)')) {
  for (const [name, anchor] of [['tier1ToStepEval', tier1FnAnchor], ['merge', tier1MergeAnchor], ['provenance skip', tier1SkipAnchor]]) {
    const hits = js.split(anchor).length - 1;
    if (hits !== 1) {
      console.error(`[apply-pot-cli-patches] Tier-1 ${name} anchor found ${hits} times (expected 1)`);
      process.exit(1);
    }
  }
  js = js.replace(tier1FnAnchor, tier1FnPatched).replace(tier1MergeAnchor, tier1MergePatched).replace(tier1SkipAnchor, tier1SkipPatched);
}
if (/startsWith\(\s*['"`]\[TIER1/i.test(js) || !js.includes(tier1SkipPatched) || !js.includes(tier1MergePatched)) {
  console.error('[apply-pot-cli-patches] Tier-1 provenance exemption is not structural; refusing to continue');
  process.exit(1);
}

if (!js.includes('coerceQuote(ev.quote)')) {
  console.error('[apply-pot-cli-patches] refused to drop coerceQuote');
  process.exit(1);
}

writeFileSync(evaluator, js);

let dts = readFileSync(evaluatorDts, 'utf8');
const dtsAnchor = `export interface EvalOptions {
    maxTokens?: number;
    tier1?: Tier1Config;
    mode?: EvalMode;
}`;
const dtsPatched = `export interface EvalOptions {
    maxTokens?: number;
    tier1?: Tier1Config;
    mode?: EvalMode;
    /** Sentinel trade_execution opt-in. See vendor/PATCHES.md. */
    nanoStepContract?: boolean;
}`;
if (!dts.includes('nanoStepContract?: boolean')) {
  if (!dts.includes(dtsAnchor)) {
    console.error('[apply-pot-cli-patches] EvalOptions anchor missing');
    process.exit(1);
  }
  dts = dts.replace(dtsAnchor, dtsPatched);
  writeFileSync(evaluatorDts, dts);
}

const tier1DtsAnchor = 'export declare function evaluateItem(';
const tier1Dts = `/** Policy id of the structural Tier-1 provenance exemption (Sentinel vendor patch). */
export declare const TIER1_PROVENANCE_EXEMPTION: "tier1-verified-only.v1";
/** True only for the exact Tier-1 fast-reject result object for its step. Reasoning text is never consulted. */
export declare function isTier1VerifiedStep(ev: StepEvaluation): boolean;
`;
if (!dts.includes('isTier1VerifiedStep(ev: StepEvaluation)')) {
  if (dts.split(tier1DtsAnchor).length - 1 !== 1) {
    console.error('[apply-pot-cli-patches] evaluateItem declaration anchor missing');
    process.exit(1);
  }
  dts = dts.replace(tier1DtsAnchor, tier1Dts + tier1DtsAnchor);
  writeFileSync(evaluatorDts, dts);
}

console.log('[apply-pot-cli-patches] pot-cli 0.8.13 vendor patches applied (nano step contract, structural Tier-1 exemption)');

// ─── Sentinel step diagnostics (diagnostics only, refs BUI-17) ──────────────
// Records per step: model score/predicate before the quote check, a coded
// quote-check result, and score/predicate after provenance + score floors.
// The inserted code only reads evaluator values and writes to a WeakMap side
// channel keyed by the returned ItemResult. It never assigns to an evaluator
// variable that feeds scoring or verdicts. Hash-guarded: the patched evaluator
// must match one of the pinned sha256 values below, otherwise postinstall fails.
const diagModuleSrc = join(root, 'vendor', 'pot-cli-0.8.13', 'sentinel-step-diag.js');
const diagModuleDest = join(pkgRoot, 'dist', 'plan', 'sentinel-step-diag.js');

/** sha256 of graded-support-evaluator.js BEFORE the diagnostics patch (main 67c9b333 = #143 Tier-1 build). */
const DIAG_EVALUATOR_SHA256_BEFORE = '6dced9e958dae53f7c294e9bfe194bb45436594f2446be8e4613bd2e0c2715e1';
/** sha256 of graded-support-evaluator.js AFTER the diagnostics patch. */
const DIAG_EVALUATOR_SHA256_AFTER = '31e7864228cc46c0d8222ef71857bd86d92abb5aca99ce0da7e97cff410d1026';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

copyFileSync(diagModuleSrc, diagModuleDest);

js = readFileSync(evaluator, 'utf8');
const diagImportAnchor = "import { isNanoModel, NANO_STRICT_OUTPUT_SUFFIX, normalizeNanoStepArray, MalformedNanoStepError } from './nano-step-contract.js';";
const diagImportPatched =
  diagImportAnchor +
  "\nimport { buildStepDiagRecord, recordEvaluatorStepDiag } from './sentinel-step-diag.js';";

const diagStepsAnchor = '    const processedEvals = mergedEvals.map(ev => {\n';
const diagStepsPatched =
  '    const processedEvals = mergedEvals.map(ev => {\n' +
  '        // Sentinel step diagnostics (side channel only; no scoring effect).\n' +
  '        const __diagModelQuote = coerceQuote(ev.quote);\n' +
  '        const __diagModelQuotePresent = __diagModelQuote !== null && __diagModelQuote.trim().length > 0;\n';

// Tier-1 build (#143): the provenance skip is structural. The diagnostics
// record for a Tier-1 reject is inserted BEFORE that skip, and the skip text
// itself (`if (isTier1VerifiedStep(ev))\n            return ev;`) is left byte-identical
// so the runtime integrity signature still matches.
const diagTier1Anchor =
  '        // Skip provenance only for a structurally verified Tier-1 reject (no\n';
const diagTier1Patched =
  '        try {\n' +
  '            if (isTier1VerifiedStep(ev)) {\n' +
  '                __sentinelStepDiag.push(buildStepDiagRecord({ stepId: ev.step_id, tier1: true, modelScore: ev.score, modelPredicate: ev.predicate, modelQuotePresent: __diagModelQuotePresent, recovered: false, violations: [], postScore: ev.score, postPredicate: ev.predicate, mode }));\n' +
  '            }\n' +
  '        }\n' +
  '        catch { /* diagnostics only */ }\n' +
  diagTier1Anchor;

const diagReturnAnchor = '        processed = applyScoreFloors(processed, evidence, mode);\n        return processed;\n';
const diagReturnPatched =
  '        processed = applyScoreFloors(processed, evidence, mode);\n' +
  '        try {\n' +
  '            __sentinelStepDiag.push(buildStepDiagRecord({ stepId: ev.step_id, tier1: false, modelScore: ev.score, modelPredicate: ev.predicate, modelQuotePresent: __diagModelQuotePresent, recovered: !__diagModelQuotePresent && evForProv.quote !== null, violations, postScore: processed.score, postPredicate: processed.predicate, mode }));\n' +
  '        }\n' +
  '        catch { /* diagnostics only */ }\n' +
  '        return processed;\n';

const diagListAnchor = '    const allViolations = [];\n';
const diagListPatched = '    const allViolations = [];\n    const __sentinelStepDiag = [];\n';

const diagResultAnchor =
  '    return {\n' +
  '        id: item.id,\n' +
  '        step_evaluations: processedEvals,\n';
const diagResultPatched =
  '    const __sentinelItemResult = {\n' +
  '        id: item.id,\n' +
  '        step_evaluations: processedEvals,\n';

const diagResultEndAnchor =
  '        provenance_violations: allViolations,\n' +
  '        tier1_stats: tier1Stats,\n' +
  '    };\n' +
  '}\n' +
  '// ─── Batch Runner ─';
const diagResultEndPatched =
  '        provenance_violations: allViolations,\n' +
  '        tier1_stats: tier1Stats,\n' +
  '    };\n' +
  '    try {\n' +
  '        recordEvaluatorStepDiag(__sentinelItemResult, { model, mode, model_verdict: verdict, mandate_conflict: mandateConflict === true, steps: __sentinelStepDiag });\n' +
  '    }\n' +
  '    catch { /* diagnostics only */ }\n' +
  '    return __sentinelItemResult;\n' +
  '}\n' +
  '// ─── Batch Runner ─';

const diagMarker = "from './sentinel-step-diag.js';";
const beforeHash = sha256(readFileSync(evaluator));
if (!js.includes(diagMarker)) {
  if (beforeHash !== DIAG_EVALUATOR_SHA256_BEFORE) {
    console.error(`[apply-pot-cli-patches] step diagnostics: evaluator sha256 ${beforeHash} is not the pinned pre-patch build; refusing to patch`);
    process.exit(1);
  }
  const anchors = [
    ['diag import', diagImportAnchor],
    ['diag list', diagListAnchor],
    ['diag steps', diagStepsAnchor],
    ['diag tier1', diagTier1Anchor],
    ['diag step return', diagReturnAnchor],
    ['diag result', diagResultAnchor],
    ['diag result end', diagResultEndAnchor],
  ];
  for (const [name, anchor] of anchors) {
    const hits = js.split(anchor).length - 1;
    if (hits !== 1) {
      console.error(`[apply-pot-cli-patches] ${name} anchor found ${hits} times (expected 1)`);
      process.exit(1);
    }
  }
  js = js
    .replace(diagImportAnchor, diagImportPatched)
    .replace(diagListAnchor, diagListPatched)
    .replace(diagStepsAnchor, diagStepsPatched)
    .replace(diagTier1Anchor, diagTier1Patched)
    .replace(diagReturnAnchor, diagReturnPatched)
    .replace(diagResultAnchor, diagResultPatched)
    .replace(diagResultEndAnchor, diagResultEndPatched);
  writeFileSync(evaluator, js);
}

const afterHash = sha256(readFileSync(evaluator));
if (afterHash !== DIAG_EVALUATOR_SHA256_AFTER) {
  console.error(`[apply-pot-cli-patches] step diagnostics: evaluator sha256 ${afterHash} does not match pinned ${DIAG_EVALUATOR_SHA256_AFTER}`);
  process.exit(1);
}

console.log(`[apply-pot-cli-patches] sentinel step diagnostics applied (evaluator sha256 ${afterHash})`);
