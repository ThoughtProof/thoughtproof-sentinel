/**
 * Fail-closed guard for the loaded pot-cli build (tier1-citation-fix).
 *
 * Sentinel's evaluator safety depends on the vendored postinstall patch of the
 * pot-cli 0.8.13 dist (scripts/apply-pot-cli-patches.mjs). With postinstall
 * skipped (`npm ci --ignore-scripts`), upstream 0.8.13 would skip the citation
 * check for any model step whose reasoning starts with `[TIER1`.
 *
 * This guard resolves the module that `pot-cli/plv` actually loads, hashes it
 * and checks the patch signatures (nano step contract, structural Tier-1 exemption). Verify returns 503 before billing and before
 * any model call when the check fails; the cascade runner refuses to run.
 * The result carries reason codes and a digest only.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const POT_CLI_INTEGRITY_ERROR_CODE = 'EVALUATOR_INTEGRITY_UNAVAILABLE' as const;
export const POT_CLI_INTEGRITY_ERROR_MESSAGE = 'Verification service temporarily unavailable';

export interface PotCliIntegrity {
  ok: boolean;
  /** Closed-set reason codes; empty when ok. */
  reasons: string[];
  /** Resolved path of the evaluator module behind `pot-cli/plv`. */
  modulePath: string | null;
  /** sha256 of that file as read at check time. */
  sha256: string | null;
}

/** Signatures the patched evaluator must contain (exact compiled text). */
const REQUIRED: ReadonlyArray<readonly [string, string]> = [
  ['tier1_exemption_policy', "export const TIER1_PROVENANCE_EXEMPTION = 'tier1-verified-only.v1';"],
  ['tier1_exemption_predicate', 'export function isTier1VerifiedStep(ev) {'],
  ['tier1_exemption_registration', 'tier1VerifiedEvals.set(ev, t1.stepId);'],
  ['tier1_provenance_skip_structural', 'if (isTier1VerifiedStep(ev))\n            return ev;'],
  ['tier1_merge_keeps_reject', '(t1 && isTier1VerifiedStep(t1) ? t1 : undefined) ?? t2 ?? t1 ?? {'],
  ['nano_step_contract', 'options.nanoStepContract === true'],
];

/** Text-keyed exemptions must be gone in any spelling. */
const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ['tier1_text_skip_present', /startsWith\(\s*['"`]\s*\[\s*TIER/i],
];

/** Pure check of one evaluator file. Exported for tests and evidence tools. */
export function inspectPotCliBuild(modulePath: string | null): PotCliIntegrity {
  if (!modulePath || !existsSync(modulePath)) {
    return { ok: false, reasons: ['pot_cli_unresolved'], modulePath, sha256: null };
  }
  let text: string;
  let sha256: string;
  try {
    const buf = readFileSync(modulePath);
    sha256 = createHash('sha256').update(buf).digest('hex');
    text = buf.toString('utf8');
  } catch {
    return { ok: false, reasons: ['pot_cli_unreadable'], modulePath, sha256: null };
  }
  const reasons: string[] = [];
  for (const [code, sig] of REQUIRED) {
    if (!text.includes(sig)) reasons.push(`missing_${code}`);
  }
  for (const [code, re] of FORBIDDEN) {
    if (re.test(text)) reasons.push(code);
  }
  for (const sibling of ['nano-step-contract.js']) {
    if (!existsSync(join(dirname(modulePath), sibling))) reasons.push(`missing_${sibling.replace(/\W/g, '_')}`);
  }
  return { ok: reasons.length === 0, reasons, modulePath, sha256 };
}

/** Path of the module `pot-cli/plv` resolves to from this file. */
export function resolvePotCliEvaluatorPath(): string | null {
  try {
    return createRequire(import.meta.url).resolve('pot-cli/plv');
  } catch {
    return null;
  }
}

let cached: PotCliIntegrity | null = null;
let pathOverrideForTests: string | null | undefined;

/** Integrity of the loaded build. Checked once per process. */
export function potCliIntegrity(): PotCliIntegrity {
  if (!cached) {
    const path = pathOverrideForTests !== undefined ? pathOverrideForTests : resolvePotCliEvaluatorPath();
    cached = inspectPotCliBuild(path);
    if (!cached.ok) {
      console.error(`[pot-cli-integrity] evaluator build rejected: ${cached.reasons.join(',')}`);
    }
  }
  return cached;
}

/** Test hook: check another file (or the resolved one with undefined). */
export function _setPotCliIntegrityPathForTests(path: string | null | undefined): void {
  pathOverrideForTests = path;
  cached = null;
}

export class PotCliIntegrityError extends Error {
  readonly code = POT_CLI_INTEGRITY_ERROR_CODE;
  constructor(readonly reasons: string[]) {
    super(`pot-cli evaluator integrity check failed (${reasons.join(',')})`);
    this.name = 'PotCliIntegrityError';
  }
}

export function assertPotCliIntegrity(): void {
  const r = potCliIntegrity();
  if (!r.ok) throw new PotCliIntegrityError(r.reasons);
}

export function isPotCliIntegrityError(error: unknown): error is PotCliIntegrityError {
  return error instanceof PotCliIntegrityError;
}

export function potCliIntegrityUnavailablePayload(requestId: string): {
  error: typeof POT_CLI_INTEGRITY_ERROR_MESSAGE;
  code: typeof POT_CLI_INTEGRITY_ERROR_CODE;
  request_id: string;
} {
  return { error: POT_CLI_INTEGRITY_ERROR_MESSAGE, code: POT_CLI_INTEGRITY_ERROR_CODE, request_id: requestId };
}
