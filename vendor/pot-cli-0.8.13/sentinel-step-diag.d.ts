export function stepPredicateBand(score: unknown, mode: string, checkedQuotePresent: boolean): string;
export function classifyQuoteCheck(input: {
  tier1?: boolean;
  modelQuotePresent?: boolean;
  recovered?: boolean;
  violations?: unknown;
}): string;
export function buildStepDiagRecord(input: Record<string, unknown>): Record<string, unknown>;
export function recordEvaluatorStepDiag(resultObject: unknown, diag: unknown): void;
export function readEvaluatorStepDiag(resultObject: unknown): unknown;
