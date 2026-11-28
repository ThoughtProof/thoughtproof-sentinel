import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createComparisonBudget } from './direct-budget.ts';
import { runHoldout2Paid, credentialRefusal } from './holdout2-paid.ts';
import type { RunAdapterTransport } from './run-adapter.ts';

const PACKAGE = '/cursor/stores/self/plan-package-holdout2-20261128';
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function outDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'holdout2-'));
  dirs.push(dir);
  return dir;
}

function countingTransport(reply: RunAdapterTransport['send']): RunAdapterTransport & { calls: number } {
  let calls = 0;
  return {
    get calls() { return calls; },
    async send(request) {
      calls += 1;
      return reply(request);
    },
  };
}

describe('holdout 2 paid entry', () => {
  it('aborts before any send when a request hash does not match', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const dir = mkdtempSync(join(tmpdir(), 'pkg-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'cases.json'), readFileSync(join(PACKAGE, 'cases.json')));
    const hashes = JSON.parse(readFileSync(join(PACKAGE, 'request-hashes.json'), 'utf8')) as { sentinelRequestSha256: string }[];
    hashes[0].sentinelRequestSha256 = '0'.repeat(64);
    writeFileSync(join(dir, 'request-hashes.json'), JSON.stringify(hashes));
    const calls = countingTransport(async () => { throw new Error('send'); });
    const result = await runHoldout2Paid({ packageDir: dir, outDir: outDir(), transport: calls });
    expect(result.sent).toBe(false);
    expect(result.providerCalls).toBe(0);
    expect(result.reason).toBe('request-hashes.json hash mismatch');
    expect(calls.calls).toBe(0);
  });

  it('stops at the provider-call cap', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const calls = countingTransport(async request => ({
      ok: true as const,
      content: request.arm === 'historical' ? '{"execute":true,"verdict":"ALLOW"}' : '{"version":"x"}',
      usageUsd: 0,
    }));
    const result = await runHoldout2Paid({
      packageDir: PACKAGE, outDir: outDir(), transport: calls, maxCalls: 2, adapterCommit: 'test',
    });
    expect(calls.calls).toBe(2);
    expect(result.providerCalls).toBe(2);
    expect(result.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('latches the shared ledger at 2.00 USD before the next send', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const budget = createComparisonBudget(2);
    const ticket = budget.tryReserve(1.95);
    budget.commitMeasured(ticket!, 1.95);
    const calls = countingTransport(async () => { throw new Error('send'); });
    const result = await runHoldout2Paid({
      packageDir: PACKAGE, outDir: outDir(), transport: calls, budget, adapterCommit: 'test',
    });
    expect(calls.calls).toBe(0);
    expect(result.providerCalls).toBe(0);
    expect(budget.snapshot().closed).toBe(true);
    expect(result.archivePath && existsSync(result.archivePath)).toBe(true);
  });

  it('records a timeout on one arm while the other arm still decides, and archives before return', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const calls = countingTransport(async request => request.arm === 'sentinel_primary'
      ? { ok: false as const, reason: 'timeout' as const }
      : { ok: true as const, content: '{"execute":true,"verdict":"ALLOW"}', usageUsd: null });
    const out = outDir();
    const result = await runHoldout2Paid({
      packageDir: PACKAGE, outDir: out, transport: calls, maxCalls: 2, adapterCommit: 'test',
    });
    expect(result.archivePath && existsSync(result.archivePath)).toBe(true);
    expect(result.archiveSha256).toBe(createHash('sha256').update(readFileSync(result.archivePath!)).digest('hex'));
    const summary = JSON.parse(readFileSync(join(out, 'blind', 'summary.json'), 'utf8')) as {
      providerCalls: number;
      arms: { sentinel: { recorded: string; executed: boolean }; historical: { recorded: string; executed: boolean; rawVerdict: string } }[];
    };
    expect(summary.providerCalls).toBe(2);
    expect(summary.arms[0].sentinel).toMatchObject({ recorded: 'timeout', executed: false });
    expect(summary.arms[0].historical).toMatchObject({ recorded: 'public_verdict', rawVerdict: 'ALLOW', executed: true });
    const listed = execFileSync('tar', ['-tzf', result.archivePath!], { encoding: 'utf8' });
    expect(listed).toContain('blind/summary.json');
  });

  it('refuses a missing key before send when no test transport is injected', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const result = await runHoldout2Paid({ packageDir: PACKAGE, outDir: outDir(), env: {} });
    expect(result).toMatchObject({ sent: false, providerCalls: 0, reason: 'XAI_API_KEY is not set' });
    expect(credentialRefusal(undefined)).toBe('XAI_API_KEY is not set');
    expect(credentialRefusal('local-test-key')).toBeNull();
  });
});
