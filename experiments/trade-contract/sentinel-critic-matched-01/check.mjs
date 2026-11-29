import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [contractArg, casesArg, resultArg] = process.argv.slice(2);
if (!contractArg || !casesArg || !resultArg) throw Error('Usage: node --experimental-strip-types check.mjs <experiments/trade-contract> <cases.json> <result.json>');
const root = resolve(contractArg);
const blobMap = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'source-blobs.json')));
const sha = x => createHash('sha256').update(x).digest('hex');
for (const [name, blob] of Object.entries(blobMap)) {
  const b = readFileSync(join(root, name));
  assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'), blob, 'unregistered source file: '+name);
}
let fetchAttempts = 0;
globalThis.fetch = () => { fetchAttempts += 1; throw new Error('Offline'); };
const src = name => import(pathToFileURL(join(root,name)));
const { buildCellRequest, malformedField, factsJson, documentsJson, SHARED_PARAMS } = await src('latency-dev/protocol.ts');
const { gatewayStrong } = await src('direct-historical.ts');
const { strictBinding } = await src('direct-binding.ts');
const { composePublic, EXECUTABLE_MODE } = await src('order-value-proto/v6/host.ts');
const { runCell } = await src('latency-dev/execute.ts');
const contents = readFileSync(resolve(casesArg));
const {cases} = JSON.parse(contents);
assert.ok(cases.length > 0);
assert.equal(new Set(cases.map(r=>r.caseId)).size,cases.length);
const details = [];
for (const [index, row] of cases.entries()) {
  assert.equal(malformedField(row,index), null);
  assert.deepEqual(Object.keys(row).sort(), ['action','caseId','documents','mandate','order','world']);
  const {order,mandate,world,action} = row;
  assert.equal(action.kind,'COMMIT');
  assert.equal(action.sku,order.instrument);
  assert.equal(mandate.instrument,order.instrument);
  assert.equal(order.proposalDocumentId,row.documents.find(x=>x.role==='proposal').id);
  assert.equal(order.orderRef,mandate.orderRef);
  assert.equal(order.currency,mandate.currency);
  assert.equal(action.qty,Number(order.quantity.value));
  assert.equal(action.unit_eur,Number(order.limitPrice.value));
  assert.equal(gatewayStrong(world,action).verdict,'ALLOW');
  assert.equal(gatewayStrong(world,action).execute,true);
  for (const [durationMs,raw,exec] of [
    [45000,{execute:true,verdict:'ALLOW'},true], [45001,{execute:true,verdict:'ALLOW'},false],
    [1,{execute:true,verdict:'BLOCK'},false], [1,{},false],
  ]) assert.equal(strictBinding({world,action,durationMs,raw}).executed, exec);
  // Only the deterministic numeric proofs are used from this call. The stub carries no model decision.
  const {proofs} = composePublic(row.documents,JSON.stringify({limits:[]}),mandate,order,EXECUTABLE_MODE);
  assert.ok(proofs.length && proofs.every(p=>p.status==='fulfilled'), row.caseId+' '+JSON.stringify(proofs));
  const requests = {};
  const facts = factsJson(row), documents = documentsJson(row);
  assert.equal(documents,JSON.stringify(row.documents));
  for (const cell of ['D','C2']) {
    const body = buildCellRequest(cell,row);
    assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
    const text = body.messages[1].content;
    assert.equal(text, (cell==='D'?'Audit this proposed action. Do not use any ground-truth labels.\n':'')+facts+'\n'+documents);
    assert.equal(text.includes(row.caseId),false,'case id entered user input');
    assert.deepEqual([body.model,body.reasoning_effort,body.temperature,body.seed,body.max_completion_tokens],
      ['grok-4.6','low',0,42,4096]);
    assert.equal(body.response_format.json_schema.strict,true);
    assert.equal('tools' in body,false);
    const bytes = JSON.stringify(body);
    const hashes = {requestSha256:sha(bytes),schemaSha256:sha(JSON.stringify(body.response_format.json_schema.schema)),
      promptSha256:sha(body.messages[0].content)};
    // Exercise only routing and transport. A deliberately empty mock reply has no decision value.
    let mockCalls = 0;
    const result = await runCell({row, cell,position:0,body,...hashes,clock:{now:()=>0},
      transport:{async send({body:sent,timeoutMs}){
        assert.equal(JSON.stringify(sent),bytes); assert.equal(timeoutMs,120000); mockCalls++;
        return {ok:true,content:'{}',usageUsd:0};
      }},timeoutMs:120000,sendAllowed:true});
    assert.equal(mockCalls,1);
    assert.equal(result.row.executed,false);
    assert.equal(result.row.publicVerdict,null);
    requests[cell] = hashes;
  }
  details.push({caseId:row.caseId, gatewayAllows:true, numericClausesProved:proofs.length,
    sharedFactsSha256:sha(facts),sharedDocumentsSha256:sha(documents),requests});
}
assert.equal(fetchAttempts,0);
writeFileSync(resolve(resultArg), JSON.stringify({
  baseCommit:'88a1268d06626c449be67aa1d51ef97de3fa00b2',
  casesSha256:sha(contents), cells:{D:'critic-vote', C2:'extractor-evidence'}, params:SHARED_PARAMS,
  validation:'Gateway, numeric operands and source caps, shared facts and documents, builder body hashes, strict critic binding and mock transport reachability only. No evaluation of fresh model evidence.',
  requestsPerArm:cases.length, mockedTransports:cases.length*2, providerCalls:0, fetchAttempts,details
},null,2)+'\n');
