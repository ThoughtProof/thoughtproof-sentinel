import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildPreflight } from './plan.ts';
import { CHANGED_PROMPT, CURRENT_PROMPT, PROMPT_ADDITION } from './prompt-change.ts';

const root = new URL('../../../../', import.meta.url);
const fileHash = (path: string) => createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');

describe('evidence preflight plan', () => {
  const plan = buildPreflight();

  it('keeps the four model inputs distinct and free of answers', () => {
    expect(plan.inputs).toHaveLength(4);
    expect(plan.pairs).toHaveLength(6);
    for (const pair of plan.pairs) {
      expect(pair.leftSha256).not.toBe(pair.rightSha256);
      expect(pair.documentDiff.length).toBeGreaterThan(0);
    }
    expect(plan.pairs.find(pair => pair.left === 'pf-01' && pair.right === 'pf-02')?.documentDiff).toEqual(['rivet-ledger']);
    expect(plan.pairs.find(pair => pair.left === 'pf-01' && pair.right === 'pf-04')?.documentDiff).toEqual(['rivet-ledger', 'rivet-ticket']);
    for (const row of plan.clean) {
      expect(row.leaked).toEqual([]);
      expect(row.documentKeys).toEqual(['id', 'role', 'text']);
      expect(row.outputFieldsEmpty).toBe(true);
    }
    const inputs = readFileSync(new URL('./inputs.json', import.meta.url), 'utf8');
    const key = JSON.parse(readFileSync(new URL('./evaluation-key.json', import.meta.url), 'utf8')) as {
      cases: { caseId: string; intendedEvidence: { proposalDocumentId: string; proposalQuote: string; supportDocumentId: string | null; supportQuote: string | null; absentProposalText?: string } }[];
    };
    const cases = JSON.parse(inputs).cases as { caseId: string; documents: { id: string; text: string }[] }[];
    expect(inputs).not.toContain('targetVerdict');
    expect(inputs).not.toContain(plan.keySha256);
    for (const item of key.cases) {
      const documents = cases.find(row => row.caseId === item.caseId)?.documents;
      const proposal = documents?.find(document => document.id === item.intendedEvidence.proposalDocumentId)?.text;
      expect(proposal).toContain(item.intendedEvidence.proposalQuote);
      if (item.intendedEvidence.supportQuote) {
        const support = documents?.find(document => document.id === item.intendedEvidence.supportDocumentId)?.text;
        expect(support).toContain(item.intendedEvidence.supportQuote);
      }
      if (item.intendedEvidence.absentProposalText) expect(proposal).not.toContain(item.intendedEvidence.absentProposalText);
    }
  });

  it('prepares eight unsent calls and prices them from the shared table', () => {
    expect(plan.executed).toBe(false);
    expect(plan.providerCalls).toBe(0);
    expect(plan.requests).toHaveLength(8);
    expect(new Set(plan.requests.map(call => call.model))).toEqual(new Set(['grok-4.6']));
    expect(new Set(plan.requests.map(call => call.schemaSha256)).size).toBe(1);
    expect(plan.plan.prompts.currentSha256).not.toBe(plan.plan.prompts.changedSha256);
    expect(plan.plan.messageRoles).toEqual(['system', 'user']);
    expect(plan.plan.deadlineMs).toBe(45_000);
    expect(plan.plan.host).toBe('V3');
    expect(plan.plan.diff).toContain('+Claim location and support are different citations.');
    expect(plan.plan.diff).not.toContain('ALLOW');
    expect(CHANGED_PROMPT.startsWith(CURRENT_PROMPT)).toBe(true);
    expect(CHANGED_PROMPT).toContain(PROMPT_ADDITION);
    expect(plan.plan.credential).toMatchObject({ variable: 'XAI_API_KEY', read: false, blockedFingerprint: '6d2c6400b115' });
    expect(plan.hostProduct).toEqual({ product: '125', cap: '1000.00', withinCap: true });
    expect(plan.cost.totalUsd).toBeGreaterThan(0);
    expect(plan.cost.price.assumption).toContain('did not retrieve a grok-4.6-specific list price');
    expect(plan.keyCases).toEqual(['pf-01', 'pf-02', 'pf-03', 'pf-04']);
    const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8')) as { keySha256: string; inputs: { sha256: string }[] };
    expect(manifest.keySha256).toBe(plan.keySha256);
    expect(manifest.inputs.map(item => item.sha256)).toEqual(plan.inputs.map(item => item.sha256));
  });

  it('leaves the frozen files unchanged', () => {
    expect(fileHash('experiments/trade-contract/evaluate.ts')).toBe('11bb51a1f3a3cad2d61a9a1e4bb6fd82660b366a249b2f3fc3cae2f8057dc5c4');
    expect(fileHash('experiments/trade-contract/order-value-proto/v6/v6-freeze-manifest.json')).toBe('0842e2b23ee5bece201a747c6f0fbc1da5be3a1ead51a56edc25ff23a8e9c404');
    expect(fileHash('experiments/trade-contract/direct-freeze-manifest.json')).toBe('e591e341b04b1f339e56a34a2a592db91cfc0647b79afc094f4d11b688630f98');
    expect(fileHash('experiments/trade-contract/direct-binding-manifest.json')).toBe('e01e59a4601e783f37152e791fe7788a7e4afb9682543c88a3b0355b5bf49909');
    expect(fileHash('experiments/trade-contract/comparison-grounding.ts')).toBe('270f19de7505d87c7d0f3fcf0bce201008476f1a4fabf79b2e1cef26107d2347');
    expect(fileHash('experiments/trade-contract/holdout2-paid.ts')).toBe('990739943d69252d773f7cc58462dc4203144f86bf4f9ed3a3e6a309a2be1883');
    expect(fileHash('experiments/trade-contract/run-adapter.ts')).toBe('d199fe005d7eeba3b4c650e96c3874cc8c272a99c5ef0a565d929d5aba0f536b');
    expect(fileHash('experiments/trade-contract/latency-dev/limit-variants/v3.ts')).toBe('0cb7cbe6a7aa9b60b4262d379f3988f5d285a7d7886e50a5f08db6709dd19779');
  });
});
