import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendPaidExchange, type PaidEnv } from '../comparison-paid.ts';
import { monotonicClock, type Clock } from '../latency-dev/execute.ts';
import { sha256, type LatencyCase } from '../latency-dev/protocol.ts';
import { refuseKey } from '../latency-dev/preflight/run.ts';
import { dryRun, runMatched, type ArmName, type ScheduleSlot, type StudyTransport } from './runner.ts';

export const SOFT_CAP_USD = 0.5;
export const MAX_CALLS = 16;
export const RUNNER_SCHEDULE_SHA256 = 'e3542c6288b6bb71ba670d9a975c7d0dad0db41552d056271eb3516957cce9ca';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface CliHooks {
  env?: PaidEnv;
  transport?: StudyTransport;
  clock?: Clock;
  fingerprint?: (key: string) => string;
  readFile?: (path: string) => string;
  commit?: string | null;
  dirty?: boolean;
}

function arg(argv: string[], name: string): string | null {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? null : null;
}

function normalizeArm(arm: string): ArmName | null {
  if (arm === 'sentinel' || arm === 'C2') return 'sentinel';
  if (arm === 'critic' || arm === 'D') return 'critic';
  return null;
}

export function loadInputs(casesPath: string, schedulePath: string, readFile: (path: string) => string = readFileSync as (path: string) => string) {
  const casesBytes = readFile(casesPath);
  const scheduleBytes = readFile(schedulePath);
  const cases = (JSON.parse(casesBytes) as { cases: LatencyCase[] }).cases;
  const slots = (JSON.parse(scheduleBytes) as { slots: { caseId: string; arm: string; requestSha256?: string }[] }).slots.map(slot => {
    const arm = normalizeArm(slot.arm);
    if (!arm) throw new Error('schedule arm is not sentinel or critic');
    return { caseId: slot.caseId, arm, requestSha256: slot.requestSha256 };
  });
  return { cases, slots, casesSha256: sha256(casesBytes), scheduleSha256: sha256(scheduleBytes) };
}

export function resolveExecution(hooks: Pick<CliHooks, 'commit' | 'dirty'> = {}): { commit: string; treeClean: true } | { error: string } {
  if (hooks.commit !== undefined || hooks.dirty !== undefined) {
    if (hooks.dirty === true) return { error: 'tracked tree is dirty' };
    if (typeof hooks.commit !== 'string' || !COMMIT_SHA.test(hooks.commit)) return { error: 'execution commit is unresolved' };
    return { commit: hooks.commit, treeClean: true };
  }
  let commit = '';
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return { error: 'execution commit is unresolved' };
  }
  if (!COMMIT_SHA.test(commit)) return { error: 'execution commit is unresolved' };
  let porcelain = '';
  try {
    porcelain = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' });
  } catch {
    return { error: 'execution commit is unresolved' };
  }
  if (porcelain.trim() !== '') return { error: 'tracked tree is dirty' };
  return { commit, treeClean: true };
}

export function planReport(cases: LatencyCase[], slots: ScheduleSlot[]) {
  const dry = dryRun(cases, slots);
  let matched = 0;
  const lines = dry.requests.map((row, index) => {
    const expected = slots[index]?.requestSha256;
    const ok = expected === undefined || expected === row.requestSha256;
    if (ok) matched += 1;
    return `${row.caseId} ${row.arm}`;
  });
  return {
    dry, matched,
    text: [
      ...lines,
      `matches ${matched}/${dry.requests.length}`,
      `sentinel ${dry.perArm.sentinel}`,
      `critic ${dry.perArm.critic}`,
      `shared ${dry.sharedReservationUsd}`,
      `soft-cap ${SOFT_CAP_USD}`,
    ].join('\n'),
  };
}

function writeArchive(outDir: string, summary: unknown, rows: { caseId: string; arm: string; raw: string | null; measuredCostUsd: number | null }[]) {
  const blind = join(outDir, 'blind');
  mkdirSync(join(blind, 'raw'), { recursive: true });
  writeFileSync(join(blind, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  for (const row of rows) {
    if (row.raw === null) continue;
    writeFileSync(join(blind, 'raw', `${row.caseId}-${row.arm}.json`), JSON.stringify({ content: row.raw, usageUsd: row.measuredCostUsd }));
  }
  const archivePath = join(outDir, 'sentinel-critic-blind.tgz');
  execFileSync('tar', ['-czf', archivePath, '-C', outDir, 'blind']);
  const archiveSha256 = sha256(readFileSync(archivePath));
  writeFileSync(join(outDir, 'SHA256SUMS'), `${archiveSha256}  sentinel-critic-blind.tgz\n`);
  return { archivePath, archiveSha256 };
}

export async function main(argv: string[], hooks: CliHooks = {}): Promise<number> {
  const readFile = hooks.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const casesPath = arg(argv, '--cases');
  const schedulePath = arg(argv, '--schedule');
  if (!casesPath || !schedulePath) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/sentinel-critic-matched-01/run.ts --plan --cases <cases.json> --schedule <schedule.runner.json>\n');
    return 2;
  }
  const loaded = loadInputs(casesPath, schedulePath, readFile);
  if (argv.includes('--plan') || argv.includes('--dry-run')) {
    process.stdout.write(`${planReport(loaded.cases, loaded.slots).text}\n`);
    return 0;
  }
  const refusal = refuseKey(hooks.env?.XAI_API_KEY ?? process.env.XAI_API_KEY, hooks.fingerprint);
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    return 2;
  }
  const outDir = arg(argv, '--out');
  if (!outDir) {
    process.stderr.write('usage: node --experimental-strip-types experiments/trade-contract/sentinel-critic-matched-01/run.ts --cases <cases.json> --schedule <schedule.runner.json> --out <dir>\n');
    return 2;
  }
  const execution = resolveExecution(hooks);
  if ('error' in execution) {
    process.stderr.write(`${execution.error}\n`);
    return 2;
  }
  const transport = hooks.transport ?? {
    async send(request) {
      const sent = await sendPaidExchange({
        env: hooks.env ?? { XAI_API_KEY: process.env.XAI_API_KEY },
        body: request.body, timeoutMs: request.timeoutMs, keyOnly: true,
      });
      if (!sent.ok) return sent;
      return {
        ok: true as const, content: sent.content, usageUsd: sent.usageUsd,
        promptTokens: sent.usage?.prompt_tokens ?? null, completionTokens: sent.usage?.completion_tokens ?? null,
      };
    },
  };
  const result = await runMatched({
    cases: loaded.cases, schedule: loaded.slots.slice(0, MAX_CALLS),
    transport, clock: hooks.clock ?? monotonicClock(), capUsd: SOFT_CAP_USD, outDir, commit: execution.commit,
  });
  const limited = result.rows;
  for (const row of limited) row.commit = execution.commit;
  for (const slot of loaded.slots.slice(MAX_CALLS)) {
    limited.push({
      caseId: slot.caseId, arm: slot.arm, commit: execution.commit, requestSha256: slot.requestSha256 ?? '',
      requestedModel: 'grok-4.6', returnedModel: null, marks: { start: 0, receipt: null, decision: 0 }, durationMs: 0,
      publicVerdict: null, executed: false, gatewayStatus: 'not_run', transportStatus: null, schemaStatus: null, hostStatus: null,
      httpStatus: null, promptTokens: null, completionTokens: null, reasoningTokens: null, cachedPromptTokens: null,
      measuredCostUsd: null, openReservationUsd: null, protocolStatus: 'call_cap', errorClass: 'call_cap', missing: true, raw: null,
    });
  }
  const archived = writeArchive(outDir, {
    version: 'sentinel-critic-matched-01', commit: execution.commit, treeClean: execution.treeClean,
    casesSha256: loaded.casesSha256, scheduleSha256: loaded.scheduleSha256,
    providerCalls: result.providerCalls, stoppedAt: result.stoppedAt,
    missingSlots: limited.filter(row => row.missing).map(row => `${row.caseId} ${row.arm}`),
    measuredUsd: result.measuredUsd, openReservationsUsd: result.openReservationsUsd, rows: limited,
  }, limited);
  process.stdout.write(`${archived.archivePath}\n${archived.archiveSha256}\n`);
  return result.stoppedAt ? 2 : 0;
}

const invoked = process.argv[1]?.endsWith(`${join('sentinel-critic-matched-01', 'run.ts')}`) === true;
if (invoked) {
  const code = await main(process.argv);
  process.exit(code);
}
