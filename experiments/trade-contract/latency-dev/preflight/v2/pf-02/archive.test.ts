import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const ARCHIVE_SHA256 = '5ca2456ac979689117b86df3521e368f3d2e5718534830aad459d8774cdfb688';
const archive = process.env.PF02_BLIND_ARCHIVE;

describe.skipIf(!archive)('pf-02 paid archive proof; set PF02_BLIND_ARCHIVE or this proof is skipped', () => {
  it('matches archiveresult.json', () => {
    const lokal = join(mkdtempSync(join(tmpdir(), 'pf02-archive-')), 'lokal.json');
    const stdout = execFileSync('node', ['archivtest.mjs', archive!, HERE], { cwd: HERE, encoding: 'utf8' });
    writeFileSync(lokal, stdout);
    execFileSync('cmp', [lokal, join(HERE, 'archiveresult.json')]);
    const result = JSON.parse(stdout) as {
      archiveSha256: string;
      comparisons: { arm: string; requestSha256: string; claimCount: number; postHocScore: { hit: boolean } }[];
      mutations: { removedTargetIn: string; hits: Record<string, boolean> }[];
    };
    expect(result.archiveSha256).toBe(ARCHIVE_SHA256);
    const current = result.comparisons.find(row => row.arm === 'current');
    const changed = result.comparisons.find(row => row.arm === 'changed');
    expect(current?.requestSha256).toBe('2649b7dabf129a7531dda4a40f5665a3f1bd5d539fffd8bd46eb314da2efd41f');
    expect(changed?.requestSha256).toBe('6f33e5574b71e8ea12f11e7078784a8f74fd1e9bdbc826b3a411325d8e0c4b2a');
    expect(current?.claimCount).toBe(4);
    expect(changed?.claimCount).toBe(2);
    expect(current?.postHocScore.hit).toBe(true);
    expect(changed?.postHocScore.hit).toBe(true);
    expect(result.mutations).toEqual([
      { removedTargetIn: 'current', hits: { current: false, changed: true } },
      { removedTargetIn: 'changed', hits: { current: true, changed: false } },
    ]);
    expect(readFileSync(join(HERE, 'archiveresult.json'), 'utf8')).toBe(stdout);
  });
});
