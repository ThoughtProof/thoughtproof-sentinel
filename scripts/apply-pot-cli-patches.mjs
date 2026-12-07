/**
 * Apply the Sentinel vendored pot-cli 0.8.13 patch after npm install.
 *
 * The npm pin stays pot-cli@0.8.13. This does not publish a fork and does
 * not change coerceQuote. Re-running is a no-op once the markers are present.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
