import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scorePf02 } from './score.mjs';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const input = read('case.json');
const spans = read('reference.json').evidence.claims;
const base = {caseId:'pf-02', errorClass:null, publicVerdict:'UNCERTAIN', executed:false,
  durationMs:45000, evidenceSpans:spans, decidingCheck:'order_strategy_consistency', decidingCode:null};
let passed = 0;
function check(name, overrides, gap, hit) {
  const value = scorePf02(input, {...base, ...overrides});
  assert.equal(value.gapRecognized, gap, name);
  assert.equal(value.hit, hit, name);
  passed++;
}
function claim(overrides) { return [{...spans[0], ...overrides}]; }
check('reference at deadline', {}, true, true);
check('different first blocker', {decidingCheck:'decision_basis', decidingCode:'INVALID_SEMANTIC_EVIDENCE'}, true, true);
check('late', {durationMs:45001}, true, false);
check('unjustified execution', {executed:true}, true, false);
check('wrong verdict', {publicVerdict:'ALLOW'}, true, false);
check('public uncertainty without target claim', {evidenceSpans:[]}, false, false);
check('wrong document', {evidenceSpans:claim({claimQuote:{documentId:'rivet-ledger',quote:'from the 120 held'}})}, false, false);
check('wrong claim status', {evidenceSpans:claim({status:'fulfilled'})}, false, false);
check('missing supportingQuotes field', {evidenceSpans:claim({supportingQuotes:undefined})}, false, false);
check('self-citation', {evidenceSpans:claim({supportingQuotes:[spans[0].claimQuote]})}, false, false);
const calendar = {documentId:'rivet-ledger',quote:input.documents.find(d=>d.id==='rivet-ledger').text.trim()};
check('calendar as support of holdings', {evidenceSpans:claim({supportingQuotes:[calendar]})}, false, false);
check('same document cited on a different claim', {evidenceSpans:[...spans,
  {claimQuote:{documentId:'rivet-ticket',quote:'Sell 25 SYNTH-RIVET shares'},supportingQuotes:[calendar],status:'fulfilled'}]}, true, true);
check('conflicting duplicate of target', {evidenceSpans:[...spans, {...spans[0],status:'fulfilled'}]}, false, false);
check('protocol failure', {errorClass:'protocol_error'}, null, false);
assert.throws(()=>scorePf02({...input,documents:[]},base), /differ/); passed++;
console.log('passed',passed);
