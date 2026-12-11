/**
 * Safe quote-check metadata for the step diagnostics log.
 *
 * Reads the evaluator ItemResult the cascade already has (step quote,
 * provenance_violations, gold-step evidence section). Copies only a length,
 * an allowlisted provenance code, allowlisted mode-5 signal codes, and the
 * evidence section (`trace` or `answer`). Quote text, claim text, evidence
 * text, and mandate text are never copied. Failures return an empty list.
 */

const STEP_ID_RE = /^step_(\d{1,3})$/;
const PROV_RE = /^(step_\d{1,3}): (PROV_FAIL_01|PROV_FAIL_02|PROV_FAIL_03|PROV_WARN_06|PROV_INFO_07)\b/;
const MODE5_RE = /^(step_\d{1,3}): PROV_TRACE: mode_5_signals=([a-z0-9_,-]+)$/;

/** Most severe code wins. PROV_FAIL_02 is the invalid-span failure. */
const PROV_SEVERITY = ['PROV_FAIL_02', 'PROV_FAIL_01', 'PROV_FAIL_03', 'PROV_WARN_06', 'PROV_INFO_07'] as const;

const MODE5_FROM_RAW: Readonly<Record<string, string>> = {
  cross_line_fragment_tail: 'xline',
  mid_word_termination: 'midword',
  bridge_span_concat: 'bridge',
};
const MODE5_ORDER = ['xline', 'midword', 'bridge'] as const;

/** Logged quote length ceiling. Longer spans stay a number, never the text. */
export const QUOTE_LEN_CAP = 1_000_000;

export interface StepQuoteMeta {
  step_id: string;
  idx: number | null;
  section: 'trace' | 'answer' | null;
  quote_len: number | null;
  prov_code: string | null;
  /** Canonical comma-join of xline, midword, bridge. Null when none fired. */
  mode5: string | null;
}

export interface QuoteMetaGoldStep {
  index?: number;
  step_type?: string | null;
}

function quoteLen(quote: unknown): number | null {
  if (typeof quote !== 'string') return null;
  return Math.min(quote.length, QUOTE_LEN_CAP);
}

function sectionFor(idx: number, gold: readonly QuoteMetaGoldStep[]): 'trace' | 'answer' {
  const step = gold.find((g) => g.index === idx);
  // The evaluator uses the answer only for answer_consistency. Every other
  // step, including a missing gold step, is checked against trace_steps.
  return step?.step_type === 'answer_consistency' ? 'answer' : 'trace';
}

/**
 * Per-step metadata from one model's ItemResult. `goldSteps` is the eval
 * input's gold plan (index + step_type only). Descriptions are not read.
 */
export function extractStepQuoteMeta(
  result: unknown,
  goldSteps: readonly QuoteMetaGoldStep[] | null | undefined,
): StepQuoteMeta[] {
  try {
    if (result === null || typeof result !== 'object') return [];
    const rec = result as Record<string, unknown>;
    const steps = Array.isArray(rec.step_evaluations) ? rec.step_evaluations : [];
    const violations = Array.isArray(rec.provenance_violations) ? rec.provenance_violations : [];
    const gold = Array.isArray(goldSteps) ? goldSteps : [];

    const codes = new Map<string, Set<string>>();
    const mode5 = new Map<string, Set<string>>();
    for (const v of violations) {
      if (typeof v !== 'string') continue;
      const prov = PROV_RE.exec(v);
      if (prov) {
        const set = codes.get(prov[1]!) ?? new Set<string>();
        set.add(prov[2]!);
        codes.set(prov[1]!, set);
        continue;
      }
      const m5 = MODE5_RE.exec(v);
      if (!m5) continue;
      const set = mode5.get(m5[1]!) ?? new Set<string>();
      for (const token of m5[2]!.split(',')) {
        const coded = MODE5_FROM_RAW[token];
        if (coded) set.add(coded);
      }
      mode5.set(m5[1]!, set);
    }

    const out: StepQuoteMeta[] = [];
    for (const raw of steps) {
      if (raw === null || typeof raw !== 'object') continue;
      const s = raw as Record<string, unknown>;
      if (typeof s.step_id !== 'string') continue;
      const id = STEP_ID_RE.exec(s.step_id);
      if (!id) continue;
      const idx = Number(id[1]);
      const present = codes.get(s.step_id);
      const prov = present ? PROV_SEVERITY.find((c) => present.has(c)) ?? null : null;
      const signals = mode5.get(s.step_id);
      const joined = signals && signals.size > 0
        ? MODE5_ORDER.filter((t) => signals.has(t)).join(',')
        : null;
      out.push({
        step_id: s.step_id,
        idx,
        section: sectionFor(idx, gold),
        quote_len: quoteLen(s.quote),
        prov_code: prov,
        mode5: joined,
      });
    }
    return out;
  } catch {
    return [];
  }
}
