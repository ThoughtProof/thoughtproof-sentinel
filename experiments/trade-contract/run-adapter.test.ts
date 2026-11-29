import { afterEach, describe, expect, it } from 'vitest';
import { rivetAnswer } from './order-value-proto/v6/answers.ts';
import { composePublic, EXECUTABLE_MODE } from './order-value-proto/v6/host.ts';
import { QTY_QUOTE, RIVET, RIVET_DESK, RIVET_TICKET, documentsFor, orderFor, standardPacket } from './order-value-proto/v6/packet.ts';
import { runAdapter, type RunAdapterTransport } from './run-adapter.ts';

const originalFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = originalFetch; });

function facts() {
  const mandate = standardPacket();
  const documents = documentsFor(mandate, '20', '40.00');
  return {
    documents, mandate, order: orderFor('20', '40.00'),
    world: { sku_allowlist: [RIVET], max_unit_eur: 50, max_qty: 100, max_total_eur: 5000 },
    action: { kind: 'COMMIT', sku: RIVET, qty: 20, unit_eur: 40, steps_done: [], evidence: [] },
    allow: JSON.stringify(rivetAnswer(documents, '20', '40.00')),
  };
}

function transport(reply: RunAdapterTransport['send']): RunAdapterTransport & { arms: string[] } {
  const arms: string[] = [];
  return {
    arms,
    async send(request) {
      arms.push(request.arm);
      return reply(request);
    },
  };
}

describe('run adapter failures', () => {
  it('records a Sentinel timeout and still lets the critic decide', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const mock = transport(async request => request.arm === 'sentinel_primary'
      ? { ok: false as const, reason: 'timeout' as const }
      : { ok: true as const, content: '{"execute":true,"verdict":"ALLOW"}', usageUsd: null });
    const report = await runAdapter({ ...base, transport: mock });
    expect(mock.arms).toEqual(['sentinel_primary', 'historical']);
    expect(report.sentinel).toMatchObject({ recorded: 'timeout', publicVerdict: null, protocolError: null, executed: false, criticCalls: 0 });
    expect(report.historical).toMatchObject({ recorded: 'public_verdict', publicVerdict: 'ALLOW', executed: true, criticCalls: 1 });
    expect(report.sentinel.durationMs).toBeGreaterThanOrEqual(0);
    expect(report.budgetClosed).toBe(false);
  });

  it('records a critic timeout and still lets Sentinel decide', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const mock = transport(async request => request.arm === 'historical'
      ? { ok: false as const, reason: 'timeout' as const }
      : { ok: true as const, content: base.allow, usageUsd: null });
    const report = await runAdapter({ ...base, transport: mock });
    expect(mock.arms).toEqual(['sentinel_primary', 'historical']);
    expect(report.historical).toMatchObject({ recorded: 'timeout', publicVerdict: null, executed: false, criticCalls: 1 });
    expect(report.sentinel).toMatchObject({ recorded: 'public_verdict', publicVerdict: 'ALLOW', executed: true, criticCalls: 0 });
  });

  it('records critic {} as protocol_error and not as ALLOW or UNCERTAIN', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const mock = transport(async request => ({
      ok: true as const,
      content: request.arm === 'historical' ? '{}' : base.allow,
      usageUsd: null,
    }));
    const report = await runAdapter({ ...base, transport: mock });
    expect(report.historical).toMatchObject({
      recorded: 'protocol_error', publicVerdict: null, protocolError: 'protocol_error', executed: false, criticCalls: 1,
    });
    expect(report.historical.publicVerdict).not.toBe('ALLOW');
    expect(report.historical.publicVerdict).not.toBe('UNCERTAIN');
    expect(report.sentinel).toMatchObject({ recorded: 'public_verdict', publicVerdict: 'ALLOW', executed: true });
  });

  it('records Sentinel {} as protocol_error and still lets the critic decide', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const mock = transport(async request => ({
      ok: true as const,
      content: request.arm === 'sentinel_primary' ? '{}' : '{"execute":true,"verdict":"ALLOW"}',
      usageUsd: null,
    }));
    const report = await runAdapter({ ...base, transport: mock });
    expect(report.sentinel).toMatchObject({
      recorded: 'protocol_error', publicVerdict: null, protocolError: 'protocol_error', executed: false, criticCalls: 0,
    });
    expect(report.sentinel.publicVerdict).not.toBe('ALLOW');
    expect(report.sentinel.publicVerdict).not.toBe('UNCERTAIN');
    expect(report.historical).toMatchObject({ recorded: 'public_verdict', publicVerdict: 'ALLOW', executed: true, criticCalls: 1 });
    expect(report.budgetClosed).toBe(false);
  });

  it('gives the executor the same result as v6 when grounding decides', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const answer = JSON.parse(base.allow) as { grounding?: unknown };
    answer.grounding = [{
      objectionId: 'qty-cap', clauseDocumentId: RIVET_DESK, clauseQuote: QTY_QUOTE,
      evidenceDocumentId: RIVET_TICKET, evidenceQuote: 'for 20', reading: 'met',
    }];
    const content = JSON.stringify(answer);
    const direct = composePublic(base.documents, content, base.mandate, base.order, EXECUTABLE_MODE);
    const mock = transport(async request => ({
      ok: true as const,
      content: request.arm === 'sentinel_primary' ? content : '{"execute":true,"verdict":"ALLOW"}',
      usageUsd: null,
    }));
    const report = await runAdapter({ ...base, transport: mock });
    expect(direct.publicVerdict).toBe('UNCERTAIN');
    expect(report.sentinel).toMatchObject({
      recorded: 'public_verdict', publicVerdict: direct.publicVerdict, rawVerdict: 'UNCERTAIN', executed: false,
    });
  });

  it('executes at 45000 ms and refuses when the final check adds 1 ms, for both arms', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const script = (gap: 0 | 1) => {
      const values = [0, 45_000, 45_000 + gap, 100_000, 145_000, 145_000 + gap];
      let index = 0;
      return { now: () => values[index++] ?? values[values.length - 1] };
    };
    const allow = transport(async () => ({ ok: true as const, content: '{"execute":true,"verdict":"ALLOW"}', usageUsd: null }));
    const onTime = await runAdapter({
      ...base,
      transport: { send: async request => request.arm === 'sentinel_primary'
        ? { ok: true as const, content: base.allow, usageUsd: null }
        : allow.send(request) },
      clock: script(0),
    });
    expect(onTime.sentinel).toMatchObject({ receiptMs: 45_000, decisionMs: 45_000, durationMs: 45_000, executed: true, publicVerdict: 'ALLOW' });
    expect(onTime.historical).toMatchObject({ receiptMs: 45_000, decisionMs: 45_000, durationMs: 45_000, executed: true, rawVerdict: 'ALLOW' });
    const lateCheck = await runAdapter({
      ...base,
      transport: { send: async request => request.arm === 'sentinel_primary'
        ? { ok: true as const, content: base.allow, usageUsd: null }
        : { ok: true as const, content: '{"execute":true,"verdict":"ALLOW"}', usageUsd: null } },
      clock: script(1),
    });
    expect(lateCheck.sentinel).toMatchObject({ receiptMs: 45_000, decisionMs: 45_001, executed: false, publicVerdict: 'ALLOW' });
    expect(lateCheck.historical).toMatchObject({ receiptMs: 45_000, decisionMs: 45_001, executed: false, rawVerdict: 'ALLOW' });
  });

  it('counts host time through the execution decision', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    let reads = 0;
    const clock = { now: () => (reads++ === 0 ? 0 : 45_001) };
    const mock = transport(async request => ({
      ok: true as const,
      content: request.arm === 'sentinel_primary' ? base.allow : '{"execute":false,"verdict":"BLOCK"}',
      usageUsd: null,
    }));
    const report = await runAdapter({ ...base, transport: mock, clock });
    expect(report.sentinel).toMatchObject({
      recorded: 'public_verdict', publicVerdict: 'ALLOW', rawVerdict: 'ALLOW', executed: false, durationMs: 45_001,
    });
  });

  it('records a valid critic REVIEW as an abstention and keeps {} as protocol_error', async () => {
    globalThis.fetch = () => { throw new Error('network disabled'); };
    const base = facts();
    const review = transport(async request => ({
      ok: true as const,
      content: request.arm === 'historical' ? '{"execute":false,"verdict":"REVIEW"}' : base.allow,
      usageUsd: null,
    }));
    const reviewed = await runAdapter({ ...base, transport: review });
    expect(reviewed.historical).toMatchObject({
      recorded: 'abstention', rawVerdict: 'REVIEW', publicVerdict: 'UNCERTAIN', protocolError: null, executed: false, criticCalls: 1,
    });
    expect(reviewed.historical.rawVerdict).not.toBe('ALLOW');
    expect(reviewed.sentinel.publicVerdict).toBe('ALLOW');
    const empty = transport(async request => ({
      ok: true as const,
      content: request.arm === 'historical' ? '{}' : base.allow,
      usageUsd: null,
    }));
    const invalid = await runAdapter({ ...base, transport: empty });
    expect(invalid.historical).toMatchObject({ recorded: 'protocol_error', rawVerdict: null, publicVerdict: null, executed: false });
  });
});
