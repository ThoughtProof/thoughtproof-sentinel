import { readFileSync } from 'node:fs';
import { scoreArm, type ScoredArm } from '../evaluate.ts';
// Raul's scorer is the delivered JavaScript file. It has no separate type declaration.
// @ts-expect-error TS7016
import { scorePf02 } from './pf-02/score.mjs';

export const VERSION = 'pf-evidence-v2';

/** The paid v1 run stays 1/4 complete hits on each arm. v2 does not replace that result. */
export const OFFICIAL_V1 = { perArmCompleteHits: '1/4', status: 'unchanged' } as const;

export function scoreV2(inputCase: { caseId: string; documents: unknown[] }, row: Parameters<typeof scorePf02>[1], keyCase: Parameters<typeof scoreArm>[1]): { version: typeof VERSION } & Record<string, unknown> {
  if (row.caseId === 'pf-02') return { version: VERSION, ...scorePf02(inputCase, row) };
  return { version: VERSION, ...(scoreArm(row as Parameters<typeof scoreArm>[0], keyCase) as ScoredArm) };
}

export function pf02Case() {
  return JSON.parse(readFileSync(new URL('./pf-02/case.json', import.meta.url), 'utf8'));
}

export function pf02ReferenceClaims() {
  return JSON.parse(readFileSync(new URL('./pf-02/reference.json', import.meta.url), 'utf8')).evidence.claims;
}

export function pf02Retrospective() {
  return JSON.parse(readFileSync(new URL('./pf-02/retrospective.json', import.meta.url), 'utf8')) as {
    qualification: string;
    rows: { caseId: string; prompt: string; publicVerdict: string; executed: boolean; durationMs: number; postHocScore: { reportedFirstCheck: string; reportedCode: string | null; hit: boolean } }[];
  };
}
