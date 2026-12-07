/**
 * Preview-only HEAD /api/sentinel/verify integrity probe (tier1-citation-fix,
 * refs #143; Raul GO t1088u; offline).
 *
 * On VERCEL_ENV=preview, HEAD runs potCliIntegrity() inside the verify
 * function and returns before auth, rate limit, Redis, x402/billing and any
 * model or cascade code. 204 + X-Sentinel-Evaluator-Sha256 on success, 503
 * EVALUATOR_INTEGRITY_UNAVAILABLE on failure, Cache-Control: no-store on both.
 * Production (and any other env) keeps today's 405 for HEAD.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const counts = { redisNew: 0, redisOp: 0, ratelimitNew: 0, ratelimitOp: 0, fetch: 0 };

vi.mock('@upstash/redis', () => {
  class Redis {
    constructor() {
      counts.redisNew++;
      return new Proxy(this, { get: () => () => { counts.redisOp++; throw new Error('redis must not be reached'); } });
    }
    static fromEnv() { return new Redis(); }
  }
  return { Redis };
});
vi.mock('@upstash/ratelimit', () => {
  class Ratelimit {
    constructor() { counts.ratelimitNew++; }
    async limit() { counts.ratelimitOp++; throw new Error('rate limiter must not be reached'); }
    static slidingWindow() { return {}; }
    static fixedWindow() { return {}; }
  }
  return { Ratelimit };
});
vi.mock('./billing.js', () => ({
  buildBillingEvent: vi.fn(() => ({ price_usd: 0.005, platform: 'direct' })),
  recordBillingEvent: vi.fn(async () => undefined),
}));
vi.mock('./auth.js', async (orig) => {
  const m = await orig<typeof import('./auth.js')>();
  return { ...m, validateApiKey: vi.fn(m.validateApiKey), checkRateLimit: vi.fn(m.checkRateLimit), checkGlobalRateLimit: vi.fn(m.checkGlobalRateLimit) };
});
vi.mock('./middleware/x402.js', async (orig) => {
  const m = await orig<typeof import('./middleware/x402.js')>();
  return { ...m, x402Gate: vi.fn(m.x402Gate) };
});
vi.mock('./model-config.js', async (orig) => {
  const m = await orig<typeof import('./model-config.js')>();
  return { ...m, isModelConfigReady: vi.fn(m.isModelConfigReady) };
});
vi.mock('./engine/index.js', async (orig) => {
  const m = await orig<typeof import('./engine/index.js')>();
  return { ...m, verify: vi.fn(m.verify) };
});
vi.mock('./engine/cascade.js', async (orig) => {
  const m = await orig<typeof import('./engine/cascade.js')>();
  return { ...m, runSentinelCascade: vi.fn(m.runSentinelCascade) };
});
vi.mock('./engine/pot-cli-integrity.js', async (orig) => {
  const m = await orig<typeof import('./engine/pot-cli-integrity.js')>();
  return { ...m, potCliIntegrity: vi.fn(m.potCliIntegrity) };
});

import handler from '../api/sentinel/verify.js';
import { buildBillingEvent, recordBillingEvent } from './billing.js';
import { checkGlobalRateLimit, checkRateLimit, validateApiKey } from './auth.js';
import { x402Gate } from './middleware/x402.js';
import { isModelConfigReady } from './model-config.js';
import { verify } from './engine/index.js';
import { runSentinelCascade } from './engine/cascade.js';
import { _setPotCliIntegrityPathForTests, potCliIntegrity, resolvePotCliEvaluatorPath } from './engine/pot-cli-integrity.js';

const HEADER = 'X-Sentinel-Evaluator-Sha256';
/** sha256 of the patched evaluator after a fresh `npm ci` + postinstall (pot-cli 0.8.13). */
const FRESH_INSTALL_SHA256 = '31e7864228cc46c0d8222ef71857bd86d92abb5aca99ce0da7e97cff410d1026'; // main 67c9b333 + step diagnostics postinstall patch (was 6dced9e9… before it)
const results: Array<Record<string, unknown>> = [];

function spies() {
  return {
    buildBillingEvent: vi.mocked(buildBillingEvent).mock.calls.length,
    recordBillingEvent: vi.mocked(recordBillingEvent).mock.calls.length,
    x402Gate: vi.mocked(x402Gate).mock.calls.length,
    validateApiKey: vi.mocked(validateApiKey).mock.calls.length,
    checkRateLimit: vi.mocked(checkRateLimit).mock.calls.length,
    checkGlobalRateLimit: vi.mocked(checkGlobalRateLimit).mock.calls.length,
    isModelConfigReady: vi.mocked(isModelConfigReady).mock.calls.length,
    verify: vi.mocked(verify).mock.calls.length,
    runSentinelCascade: vi.mocked(runSentinelCascade).mock.calls.length,
    redisNew: counts.redisNew,
    redisOp: counts.redisOp,
    ratelimitNew: counts.ratelimitNew,
    ratelimitOp: counts.ratelimitOp,
    fetch: counts.fetch,
  };
}
const ZERO = Object.fromEntries(Object.keys(spies()).map((k) => [k, 0]));

async function call(name: string, method: string) {
  const headers: Record<string, string> = {};
  let status = 0;
  let body: unknown;
  let ended = false;
  const res: any = {
    setHeader: (k: string, v: string) => ((headers[k.toLowerCase()] = String(v)), res),
    status: (c: number) => ((status = c), res),
    json: (d: unknown) => ((body = d), (ended = true), res),
    end: () => ((ended = true), res),
  };
  await handler({ method, headers: {}, query: {}, body: undefined } as never, res as never);
  const r = { name, method, vercel_env: process.env.VERCEL_ENV ?? null, status, headers, body: body ?? null, ended, calls: spies() };
  results.push(r);
  return r;
}

const savedEnv = process.env.VERCEL_ENV;
beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(counts) as Array<keyof typeof counts>) counts[k] = 0;
  vi.stubGlobal('fetch', async () => {
    counts.fetch++;
    throw new Error('network must not be reached');
  });
  _setPotCliIntegrityPathForTests(undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedEnv;
  _setPotCliIntegrityPathForTests(undefined);
});
afterAll(() => {
  const dir = process.env.T1_EVIDENCE_DIR;
  if (dir) writeFileSync(join(dir, 'verify-preview-head-results.json'), JSON.stringify(results, null, 2));
});

describe('preview HEAD /api/sentinel/verify integrity probe', () => {
  it('preview, patched build: 204, sha256 of the resolved evaluator, no-store, zero downstream calls', async () => {
    process.env.VERCEL_ENV = 'preview';
    const path = resolvePotCliEvaluatorPath();
    expect(path).toBeTruthy();
    const expected = createHash('sha256').update(readFileSync(path!)).digest('hex');
    const r = await call('preview-head-ok', 'HEAD');
    expect(r.status).toBe(204);
    expect(r.headers[HEADER.toLowerCase()]).toBe(expected);
    expect(r.headers[HEADER.toLowerCase()]).toMatch(/^[0-9a-f]{64}$/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toBeNull();
    expect(r.ended).toBe(true);
    expect(vi.mocked(potCliIntegrity)).toHaveBeenCalledTimes(1);
    expect(r.calls).toEqual(ZERO);
  });

  it('the installed patched evaluator hashes to the fresh-install value', () => {
    const path = resolvePotCliEvaluatorPath();
    expect(createHash('sha256').update(readFileSync(path!)).digest('hex')).toBe(FRESH_INSTALL_SHA256);
  });

  it('preview, unpatched build: 503 EVALUATOR_INTEGRITY_UNAVAILABLE, no hash, no-store, zero downstream calls', async () => {
    process.env.VERCEL_ENV = 'preview';
    const dir = mkdtempSync(join(tmpdir(), 't1-head-unpatched-'));
    const file = join(dir, 'graded-support-evaluator.js');
    writeFileSync(file, "export function evaluateItem(ev) {\n        if (ev.reasoning?.startsWith('[TIER1'))\n            return ev;\n}\n");
    _setPotCliIntegrityPathForTests(file);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await call('preview-head-unpatched', 'HEAD');
    errSpy.mockRestore();
    expect(r.status).toBe(503);
    expect(r.headers[HEADER.toLowerCase()]).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-sentinel-error-code']).toBe('EVALUATOR_INTEGRITY_UNAVAILABLE');
    const body = r.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['code', 'error', 'request_id']);
    expect(body.code).toBe('EVALUATOR_INTEGRITY_UNAVAILABLE');
    expect(body.error).toBe('Verification service temporarily unavailable');
    const text = JSON.stringify({ body, headers: r.headers });
    for (const leak of [dir, 'node_modules', 'missing_', 'tier1_', 'graded-support', 'sha256']) expect(text).not.toContain(leak);
    expect(r.calls).toEqual(ZERO);
  });

  it('preview, unresolvable evaluator: 503, zero downstream calls', async () => {
    process.env.VERCEL_ENV = 'preview';
    _setPotCliIntegrityPathForTests(null);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await call('preview-head-unresolved', 'HEAD');
    errSpy.mockRestore();
    expect(r.status).toBe(503);
    expect(r.headers[HEADER.toLowerCase()]).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.calls).toEqual(ZERO);
  });

  for (const env of ['production', 'development', undefined]) {
    it(`VERCEL_ENV=${env ?? '(unset)'}: HEAD unchanged (405 METHOD_NOT_ALLOWED, no probe, no hash, no no-store)`, async () => {
      if (env === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = env;
      const r = await call(`head-${env ?? 'unset'}`, 'HEAD');
      expect(r.status).toBe(405);
      expect(r.body).toEqual({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED', allowed: ['POST'] });
      expect(r.headers[HEADER.toLowerCase()]).toBeUndefined();
      expect(r.headers['cache-control']).toBeUndefined();
      expect(vi.mocked(potCliIntegrity)).not.toHaveBeenCalled();
      expect(r.calls).toEqual(ZERO);
      // Same response as any other non-POST method in this env.
      const g = await call(`get-${env ?? 'unset'}`, 'GET');
      expect({ status: g.status, body: g.body }).toEqual({ status: r.status, body: r.body });
      expect(Object.keys(g.headers).sort()).toEqual(Object.keys(r.headers).sort());
    });
  }

  it('preview: other non-POST methods keep the 405 (probe is HEAD only)', async () => {
    process.env.VERCEL_ENV = 'preview';
    for (const m of ['GET', 'PUT', 'DELETE']) {
      const r = await call(`preview-${m}`, m);
      expect(r.status).toBe(405);
      expect(r.headers[HEADER.toLowerCase()]).toBeUndefined();
    }
    expect(vi.mocked(potCliIntegrity)).not.toHaveBeenCalled();
  });
});
