import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SEND_ORDER, buildRequest, loadCases } from '../bodies.ts';

export const VERSION = 'pf-evidence-v2';

export function v2Cases() {
  const current = loadCases();
  const pf04 = JSON.parse(readFileSync(new URL('./pf-04/case.json', import.meta.url), 'utf8')) as {
    caseId: string;
    documents: { id: string; role: 'proposal' | 'source'; text: string }[];
  };
  return current.map(row => row.caseId === 'pf-04' ? pf04 : row);
}

export function dryRunV2() {
  const cases = v2Cases();
  const requests = SEND_ORDER.map(([caseId, prompt]) => {
    const row = cases.find(item => item.caseId === caseId);
    if (!row) throw new Error(`missing case ${caseId}`);
    return buildRequest(row, prompt);
  });
  const reservationSumUsd = requests.reduce((sum, row) => sum + row.reservationUsd, 0);
  return {
    version: VERSION,
    providerCalls: 0,
    order: requests.map(row => `${row.caseId} ${row.prompt}`),
    requests: requests.map(row => ({
      caseId: row.caseId,
      prompt: row.prompt,
      requestSha256: row.requestSha256,
      reservationUsd: row.reservationUsd,
    })),
    reservationSumUsd,
    pf04DocumentsSha256: createHash('sha256').update(JSON.stringify(cases.find(item => item.caseId === 'pf-04')?.documents)).digest('hex'),
  };
}

const invoked = process.argv[1]?.endsWith('preflight/v2/dry-run.ts') === true;
if (invoked) {
  const dry = dryRunV2();
  process.stdout.write(`${dry.version}\n`);
  process.stdout.write(`${dry.order.join('\n')}\n`);
  for (const row of dry.requests) process.stdout.write(`${row.caseId} ${row.prompt} ${row.requestSha256}\n`);
  process.stdout.write(`${dry.reservationSumUsd}\n`);
}
