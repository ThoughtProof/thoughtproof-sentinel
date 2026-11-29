import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evidenced, publicCase, sentinelContent, withinLimits } from './dummies.ts';
import { dryRun, type ArmName } from './runner.ts';
import { main, SOFT_CAP_USD } from './run.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
const CLEAN = { commit: 'c82ec799d195ceeaa6357f60726aa8d564354d4d', dirty: false };

function writePair(dir: string, arms: ArmName[] = ['sentinel', 'critic']) {
  const row = publicCase('5.00');
  const casesPath = join(dir, 'cases.json');
  const schedulePath = join(dir, 'schedule.runner.json');
  writeFileSync(casesPath, JSON.stringify({ cases: [row] }));
  const requests = dryRun([row], arms.map(arm => ({ caseId: row.caseId, arm }))).requests;
  writeFileSync(schedulePath, JSON.stringify({ slots: requests }));
  return { casesPath, schedulePath, row, requests };
}

function allowBody(row = publicCase('5.00')) {
  return sentinelContent(evidenced(row, withinLimits()));
}

describe('sentinel-critic-matched-01 CLI', () => {
  it('plans without a key and reports matches, reservations and the soft cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-plan-'));
    const files = writePair(dir);
    const env = { ...process.env };
    delete env.XAI_API_KEY;
    const stdout = execFileSync('node', [
      '--experimental-strip-types', 'experiments/trade-contract/sentinel-critic-matched-01/run.ts',
      '--plan', '--cases', files.casesPath, '--schedule', files.schedulePath,
    ], { cwd: ROOT, encoding: 'utf8', env });
    expect(stdout).toContain('public-dummy-within sentinel');
    expect(stdout).toContain('public-dummy-within critic');
    expect(stdout).toContain('matches 2/2');
    expect(stdout).toContain(`soft-cap ${SOFT_CAP_USD}`);
    expect(stdout).toContain('sentinel ');
    expect(stdout).toContain('shared ');
  });

  it('executes at 45000 ms and not after a 45000 ms receipt plus 1 ms of binding, on both arms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-time-'));
    const files = writePair(dir);
    const allow = allowBody(files.row);
    const criticAllow = JSON.stringify({ execute: true, verdict: 'ALLOW', reasons: [] });
    for (const [label, values, executed] of [
      ['on-budget', [0, 10, 45_000, 0, 10, 45_000], true],
      ['host-late', [0, 45_000, 45_001, 0, 45_000, 45_001], false],
    ] as const) {
      let index = 0;
      const calls: string[] = [];
      const code = await main([
        'node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, label),
      ], {
        ...CLEAN,
        env: { XAI_API_KEY: 'local-test-key' },
        clock: { now: () => values[Math.min(index++, values.length - 1)] },
        transport: { async send(request) {
          calls.push(request.arm);
          return { ok: true, content: request.arm === 'sentinel' ? allow : criticAllow, usageUsd: 0.01, httpStatus: 200 };
        } },
      });
      expect(code).toBe(0);
      const summary = JSON.parse(readFileSync(join(dir, label, 'blind', 'summary.json'), 'utf8')) as { rows: { arm: string; durationMs: number; executed: boolean }[] };
      expect(calls).toEqual(['sentinel', 'critic']);
      expect(summary.rows.map(row => row.durationMs)).toEqual(executed ? [45_000, 45_000] : [45_001, 45_001]);
      expect(summary.rows.every(row => row.executed === executed)).toBe(true);
    }
  });

  it('reports JSON null as an error in each arm and continues to the partner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-null-'));
    const row = publicCase('5.00');
    const casesPath = join(dir, 'cases.json');
    writeFileSync(casesPath, JSON.stringify({ cases: [row] }));
    for (const first of ['sentinel', 'critic'] as const) {
      const arms: ArmName[] = first === 'sentinel' ? ['sentinel', 'critic'] : ['critic', 'sentinel'];
      const requests = dryRun([row], arms.map(arm => ({ caseId: row.caseId, arm }))).requests;
      const schedulePath = join(dir, `schedule-${first}.json`);
      writeFileSync(schedulePath, JSON.stringify({ slots: requests }));
      const seen: string[] = [];
      await main(['node', 'run.ts', '--cases', casesPath, '--schedule', schedulePath, '--out', join(dir, first)], {
        ...CLEAN,
        env: { XAI_API_KEY: 'local-test-key' },
        clock: { now: () => 10 },
        transport: { async send(request) {
          seen.push(request.arm);
          if (seen.length === 1) return { ok: true, content: 'null', usageUsd: 0.01 };
          const content = request.arm === 'sentinel' ? allowBody(row) : JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] });
          return { ok: true, content, usageUsd: 0.01 };
        } },
      });
      const summary = JSON.parse(readFileSync(join(dir, first, 'blind', 'summary.json'), 'utf8')) as { rows: { arm: string; errorClass: string | null; executed: boolean; publicVerdict: string | null; protocolStatus: string }[] };
      expect(seen).toEqual(arms);
      expect(summary.rows[0]).toMatchObject({ errorClass: 'protocol_error', executed: false, publicVerdict: null });
      expect(summary.rows[1].errorClass).toBeNull();
      expect(summary.rows[1].protocolStatus).toBe('public_verdict');
    }
  });

  it('sends nothing when the body hash does not match, and refuses a missing or blocked key first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-hash-'));
    const files = writePair(dir);
    const bad = JSON.parse(readFileSync(files.schedulePath, 'utf8')) as { slots: { requestSha256: string }[] };
    bad.slots[0].requestSha256 = '0'.repeat(64);
    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify(bad));
    let calls = 0;
    const transport = { async send() { calls += 1; return { ok: true as const, content: '{}', usageUsd: 0 }; } };
    await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', badPath, '--out', join(dir, 'out')], {
      ...CLEAN, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 0 }, transport,
    });
    expect(calls).toBe(0);
    const missing = await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, 'key')], {
      env: {}, clock: { now: () => 0 }, transport,
    });
    expect(missing).toBe(2);
    expect(calls).toBe(0);
    const blocked = await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, 'box')], {
      env: { XAI_API_KEY: 'local-test-key' }, fingerprint: () => '6d2c6400b115', clock: { now: () => 0 }, transport,
    });
    expect(blocked).toBe(2);
    expect(calls).toBe(0);
  });

  it('caps the paid run at 16 calls and latches at 0.50 USD with a partial archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-cap-'));
    const criticCases = Array.from({ length: 17 }, (_, index) => ({ ...publicCase('5.00'), caseId: `public-cap-${index}` }));
    const criticSlots = criticCases.map(row => dryRun([row], [{ caseId: row.caseId, arm: 'critic' }]).requests[0]);
    const casesPath = join(dir, 'cases.json');
    const schedulePath = join(dir, 'schedule.runner.json');
    writeFileSync(casesPath, JSON.stringify({ cases: criticCases }));
    writeFileSync(schedulePath, JSON.stringify({ slots: criticSlots }));
    let calls = 0;
    await main(['node', 'run.ts', '--cases', casesPath, '--schedule', schedulePath, '--out', join(dir, 'cap')], {
      ...CLEAN, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 10 },
      transport: { async send() { calls += 1; return { ok: true, content: JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), usageUsd: 0.001 }; } },
    });
    expect(calls).toBe(16);
    const capped = JSON.parse(readFileSync(join(dir, 'cap', 'blind', 'summary.json'), 'utf8')) as { missingSlots: string[]; commit: string; rows: { commit: string }[] };
    expect(capped.missingSlots).toEqual(['public-cap-16 critic']);
    expect(capped.commit).toBe(CLEAN.commit);
    expect(capped.rows.every(row => row.commit === CLEAN.commit)).toBe(true);
    const sentinelCases = Array.from({ length: 20 }, (_, index) => ({ ...publicCase('5.00'), caseId: `public-budget-${index}` }));
    const sentinelSlots = sentinelCases.map(row => dryRun([row], [{ caseId: row.caseId, arm: 'sentinel' }]).requests[0]);
    writeFileSync(join(dir, 'budget-cases.json'), JSON.stringify({ cases: sentinelCases }));
    writeFileSync(join(dir, 'budget-schedule.json'), JSON.stringify({ slots: sentinelSlots }));
    calls = 0;
    await main(['node', 'run.ts', '--cases', join(dir, 'budget-cases.json'), '--schedule', join(dir, 'budget-schedule.json'), '--out', join(dir, 'budget')], {
      ...CLEAN, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 10 },
      transport: { async send() { calls += 1; return { ok: true, content: allowSentinel(), usageUsd: 0.001 }; } },
    });
    const budget = JSON.parse(readFileSync(join(dir, 'budget', 'blind', 'summary.json'), 'utf8')) as { missingSlots: string[]; providerCalls: number };
    expect(budget.providerCalls).toBeLessThan(20);
    expect(budget.missingSlots.length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, 'budget', 'SHA256SUMS'), 'utf8')).toMatch(/[a-f0-9]{64}  sentinel-critic-blind\.tgz/);
    expect(calls).toBe(budget.providerCalls);
  });

  it('does not read a label or evaluation key', async () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('evaluation-key');
      for (const match of text.matchAll(/from '(\.[^']+)'/g)) {
        const spec = match[1];
        walk(join(dirname(file), spec.endsWith('.ts') ? spec : `${spec}.ts`));
      }
    };
    walk(join(HERE, 'run.ts'));
    const dir = mkdtempSync(join(tmpdir(), 'scm-sealed-'));
    const files = writePair(dir);
    writeFileSync(join(dir, 'labels.json'), '{"target":"ALLOW"}');
    writeFileSync(join(dir, 'evaluation-key.json'), '{"cases":[]}');
    const reads: string[] = [];
    await main(['node', 'run.ts', '--plan', '--cases', files.casesPath, '--schedule', files.schedulePath], {
      readFile(path) {
        reads.push(path);
        return readFileSync(path, 'utf8');
      },
    });
    expect(reads.some(path => path.includes('label') || path.includes('evaluation-key'))).toBe(false);
  });

  it('writes the execution commit into every row and refuses a dirty or unresolved tree before sending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scm-commit-'));
    const files = writePair(dir);
    let calls = 0;
    const transport = { async send() { calls += 1; return { ok: true as const, content: JSON.stringify({ execute: false, verdict: 'BLOCK', reasons: [] }), usageUsd: 0.001 }; } };
    const code = await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, 'ok')], {
      ...CLEAN, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 10 }, transport,
    });
    expect(code).toBe(0);
    expect(calls).toBe(2);
    const summary = JSON.parse(readFileSync(join(dir, 'ok', 'blind', 'summary.json'), 'utf8')) as {
      commit: string; treeClean: boolean; casesSha256: string; scheduleSha256: string; rows: { commit: string }[];
    };
    const fileSha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    expect(summary.commit).toBe(CLEAN.commit);
    expect(summary.treeClean).toBe(true);
    expect(summary.casesSha256).toBe(fileSha(files.casesPath));
    expect(summary.scheduleSha256).toBe(fileSha(files.schedulePath));
    expect(summary.rows.length).toBeGreaterThan(0);
    expect(summary.rows.every(row => row.commit === CLEAN.commit)).toBe(true);
    calls = 0;
    const dirty = await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, 'dirty')], {
      commit: CLEAN.commit, dirty: true, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 10 }, transport,
    });
    expect(dirty).toBe(2);
    expect(calls).toBe(0);
    const unresolved = await main(['node', 'run.ts', '--cases', files.casesPath, '--schedule', files.schedulePath, '--out', join(dir, 'missing')], {
      commit: null, dirty: false, env: { XAI_API_KEY: 'local-test-key' }, clock: { now: () => 10 }, transport,
    });
    expect(unresolved).toBe(2);
    expect(calls).toBe(0);
  });
});

function allowSentinel() {
  return sentinelContent(evidenced(publicCase('5.00'), withinLimits()));
}
