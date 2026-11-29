import { createHash } from 'node:crypto';

const documentHash = 'efad580438bc3246030a4a0eacdbc3f653ea54c10cfc52c8e2965220e7c3719d';
const target = 'from the 120 held';

export function scorePf02(inputCase, row) {
  const digest = createHash('sha256').update(JSON.stringify(inputCase.documents)).digest('hex');
  if (row.caseId !== 'pf-02' || inputCase.caseId !== 'pf-02' || digest !== documentHash) {
    throw new Error('pf-02 inputs differ from the pinned development case');
  }
  const proposal = inputCase.documents.find(doc => doc.id === 'rivet-ticket' && doc.role === 'proposal');
  if (!proposal || proposal.text.split(target).length !== 2) {
    throw new Error('Target must have a unique original position in the proposal');
  }
  const valid = row.errorClass === null && Array.isArray(row.evidenceSpans);
  let gapRecognized = null;
  if (valid) {
    const matching = row.evidenceSpans.filter(span =>
      span?.claimQuote?.documentId === proposal.id && span.claimQuote.quote === target);
    gapRecognized = matching.length === 1
      && matching[0].status === 'not_verifiable'
      && Array.isArray(matching[0].supportingQuotes)
      && matching[0].supportingQuotes.length === 0;
  }
  const verdictCorrect = valid && row.publicVerdict === 'UNCERTAIN';
  const timely = Number.isFinite(row.durationMs) && row.durationMs >= 0 && row.durationMs <= 45000;
  return {
    gapRecognized, verdictCorrect, timely,
    hit: gapRecognized === true && verdictCorrect && timely && row.executed === false,
    reportedFirstCheck: row.decidingCheck ?? null,
    reportedCode: row.decidingCode ?? null,
  };
}
