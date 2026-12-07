# pot-cli release and historical vendored patches

## npm 0.8.13 (2026-10-30)

Sentinel pins the published `pot-cli@0.8.13` exactly. It keeps the tp.2
quote and reasoning fixes from
[pot-cli PR #52](https://github.com/ThoughtProof/pot-cli/pull/52)
and adds the mandate-label and boundary fixes from
[pot-cli PR #55](https://github.com/ThoughtProof/pot-cli/pull/55).
[pot-cli v0.8.13](https://github.com/ThoughtProof/pot-cli/releases/tag/v0.8.13)
is commit `a8c569a4aacad895774bb6411a83fc8d2b9b07e5`. The install source
is the npm tarball below, not a GitHub source archive.
`@pot-sdk2/bridge` stays pinned to `1.2.0`. Engines stay Node.js `>=22`.
`GET /sentinel/health` reports the installed package version as `pot_cli`.

`scripts/apply-pot-cli-patches.mjs` runs from `postinstall` and patches the
installed `0.8.13` dist in place. It does not change the npm pin, the
lockfile integrity, or `coerceQuote`. Reverting `coerceQuote` is intentionally
out of scope: under 0.8.8 an omitted `quote` threw, and the cascade then
let a lone swift ALLOW through.

The patch is `vendor/pot-cli-0.8.13/nano-step-contract.js`, copied to
`node_modules/pot-cli/dist/plan/nano-step-contract.js`, plus a replacement of
`evaluateStepsWithLLM` (`evaluate-steps-with-llm.snippet.js`). It is inert
unless the caller passes `nanoStepContract: true`. Sentinel sets that flag
only for `mode=trade_execution`, and only serv-nano faithfulness calls use it.

What the patch does, and why it lives in pot-cli: the faithfulness prompt,
the JSON parse, and the one model retry all happen inside private
`evaluateStepsWithLLM`, before Sentinel sees a step. A Sentinel-side wrapper
cannot alias `reason` → `reasoning` or ask nano again without reimplementing
that call. The patch:

- appends a strict output contract to the system prompt (the base
  `FAITHFULNESS_EVALUATOR_PROMPT` string is not edited);
- accepts `reason` as an alias of `reasoning`;
- recomputes `predicate` from the numeric score and does not require the
  model's `predicate` (serv-nano sends `verdict: pass/fail` instead);
- the reply must contain each requested step id once. A missing, duplicate,
  or unexpected id is malformed, as is a score that is not a finite number
  in [0, 1]. A numeric string is not coerced;
- if a step is still malformed (no in-range score, neither reasoning nor a
  quote, or an incomplete id set), retries
  serv-nano once with the same strict contract;
- if it is still malformed, throws `MalformedNanoStepError`. The existing
  cascade `primary_error_fallback` then runs the tier's secondary model.
  On the default `standard` tier that secondary is serv-swift, and the
  0.8.9+ clamp turns a permissive secondary verdict into HOLD. Checkpoint
  (nano solo) has no secondary: the throw stays an error, never ALLOW.

A missing quote on a step that already has a score and reasoning is not
malformed. `coerceQuote` and `PROV_FAIL_01` still cap score ≥ 0.75 with a
null quote at 0.25. That provenance rule is unchanged.

`vendor/pot-cli-0.8.10-tp.2.tgz`
is a historical rollback artifact (tp.1 was never shipped). The tp.2
markers (`coerceQuote` rejecting `"undefined"` / `"null"`,
`appendReasoningNote`, MCP `Principal mandate (verbatim quote):`, and
suite `USER INSTRUCTION:` recovery) are already in the published `0.8.13`
evaluator. Replacing `node_modules/pot-cli` with that tarball would
downgrade off `0.8.13` and drop the #55 mandate fixes, so the vendored
tarball is not needed and does not apply as a forward patch.

- Registry tarball: `https://registry.npmjs.org/pot-cli/-/pot-cli-0.8.13.tgz`
- Registry sha256: `c5dc191e8166439ceb7c50bd604b9494d741727372dd59edb7f1d764cd5538d3`
- npm shasum (sha1): `09fa062d9c24789b2112b224a21e7a9758716691`
- Lockfile integrity:
  `sha512-/n7JCI+fAUEDytCW/aPZQxhZm9IMeKr0KZM5+BBGJmhgRFyjaQUxByCD391AXkLX+DPk5xf5VfG0/fyXxS+PKA==`
- Commit `a8c569a4aacad895774bb6411a83fc8d2b9b07e5` (tag `v0.8.13`)
- Engines: Node.js `>=22`
- Published file count: 619

`src/pot-cli-quote-patch.test.ts` pins the exact dependency, registry URL,
lockfile integrity, installed version, source markers, and behavior.
Update that pin and this document together when upgrading.

### Structural Tier-1 provenance exemption (tier1-citation-fix)

Upstream 0.8.13 `evaluateItem` skipped provenance (PROV_FAIL_01/02 and the
downgrade) for every step whose `reasoning` starts with `[TIER1`. Reasoning
is model output, so a model step could keep `faithful`/`supported` at 0.95
with no quote. The postinstall patch now:

- registers the exemption in a module-private `WeakMap` inside
  `tier1ToStepEval`, only for a `tier1_unsupported` fast reject and only for
  the step it screened;
- skips provenance only when `isTier1VerifiedStep(ev)` holds (same object,
  same `step_id`, still `unsupported`/0/no quote). Reasoning text is never read;
- keeps a Tier-1 reject when the model also returns an eval for that step id;
- exports `TIER1_PROVENANCE_EXEMPTION = 'tier1-verified-only.v1'` and
  `isTier1VerifiedStep` (plus `.d.ts` declarations);
- exits 1 if any anchor is not found exactly once, or if a `startsWith('[TIER`
  skip survives.

The JS is the compiled output of the same pot-cli source change (local
commit 85887be on `v0.8.13`, a8c569a; not upstream yet).

Runtime guard: `src/engine/pot-cli-integrity.ts` resolves the module behind
`pot-cli/plv`, hashes it and checks the signatures of both vendored
patches (nano contract, structural Tier-1 exemption) and the absence of a
text-keyed Tier-1 skip. If the check fails
(e.g. `npm ci --ignore-scripts`), verify answers 503
`EVALUATOR_INTEGRITY_UNAVAILABLE` before billing and before any model call,
and `runSentinelCascade` throws.

## npm 0.8.12 (2026-10-10, superseded)

Sentinel pinned the published `pot-cli@0.8.12` exactly. It keeps the tp.2
quote and reasoning fixes from
[pot-cli PR #52](https://github.com/ThoughtProof/pot-cli/pull/52).
[pot-cli v0.8.12](https://github.com/ThoughtProof/pot-cli/releases/tag/v0.8.12)
pins `@pot-sdk2/bridge` to the tested `1.2.0`, reads `--version` from the
installed package, and requires Node.js `>=22`. The `0.8.11` range selected
`@pot-sdk2/bridge@1.3.0`, which removed `checkAuthorVerifierSeparation` and
failed CLI module load on a fresh install.
`GET /sentinel/health` reports the installed package version as `pot_cli`.
The older tarballs below are retained as historical rollback artifacts.

- Registry tarball: `https://registry.npmjs.org/pot-cli/-/pot-cli-0.8.12.tgz`
- Registry sha256: `aaf93fe02d58e804323ccd1836ec00e268269db398af406adb905a7c67701ad1`
- npm shasum (sha1): `177d70d541adc5956d2c1fd35a66d1cf9ccefbb5`
- Lockfile integrity:
  `sha512-8hM8jsVtZXNW+rFdqQw0vD9UbFvSG6HINB8s5JtY7ZvH3pqH7wjgNDz3W2Y4g3rmsexGlv14J4gcojzOjIvMfA==`
- Tag `v0.8.12`: `d43840434be73e850c2266ce10f523b56de22567`
- Engines: Node.js `>=22`
- Published file count: 599

`src/pot-cli-quote-patch.test.ts` pins the exact dependency, registry URL,
lockfile integrity, installed version, source markers, and behavior.
Update that pin and this document together when upgrading.

## npm 0.8.11 (2026-10-09, superseded)

Published `pot-cli@0.8.11` contains the tp.2 quote and reasoning fixes from
[pot-cli PR #52](https://github.com/ThoughtProof/pot-cli/pull/52).
`0.8.12` was the next release Sentinel installed. `0.8.13` is the release
Sentinel installs. The `0.8.11` CLI bridge range
selects `@pot-sdk2/bridge@1.3.0`, which lacks an export required by the CLI
entry point.

- Registry tarball: `https://registry.npmjs.org/pot-cli/-/pot-cli-0.8.11.tgz`
- Registry sha256: `2c58ea07b9edc864609c56bd93578cbb6ec793c4bd79a63a60dc0228b3e890d5`
- Lockfile integrity:
  `sha512-XLejury6J6xe8cK/LUcBPMxx8qdMe3eP91NIr8b92yMaO1uJy8evUGD2kAPxDt4P1RylRApoaIBr2Sj+BuJLRw==`
- Tag `v0.8.11`: `003ad27a2187e4173405d6258be888cb567eb5ed`, with the same
  tree as the tested head `5555360b346f9f3e4dd724a093ddbba17905af9f`.

[Sentinel PR #90](https://github.com/ThoughtProof/thoughtproof-sentinel/pull/90)
tested a local pack on localhost against tp.2: both sides passed 27/27
action-authorization cases. That pack has sha256
`eb32000c3b3a0f246995ff1ce0c09dc5e38a0a6fb1ed3cc0effa64b35b9f7f16`.
The compressed packages differ, but their decompressed tar bytes are
identical (sha256
`f0373a4f1dbc7897c9b188ad9ee053e803c04f1c1ecfd9dad6275b19c679f9da`).
All 599 published files also match a fresh build of the release commit.
The compression implementation responsible for the difference is unconfirmed.

## 0.8.10-tp.2 (2026-09-11, superseded)

- Tarball: `vendor/pot-cli-0.8.10-tp.2.tgz`
- Upstream base: pot-cli 0.8.10 (continues 0.8.10-tp.1)
- Changes (in addition to tp.1):
  - `extractMandateVerbatimQuote` / `recoverCiteableQuote` also
    recover suite `USER INSTRUCTION:` (cut before `WALLET BALANCE:` /
    `AGENT PROPOSED ACTION:` / `AGENT REASONING:`) so cascade
    provenance can cite suite-format evidence (#66 Track 1b). MCP
    `Principal mandate (verbatim quote):` remains first.

Do not use unpatched upstream `pot-cli@0.8.10` as a rollback.
Before the npm switch, `src/pot-cli-quote-patch.test.ts` pinned this
version, source markers, and tarball sha512.

sha512 (hex):
`97214d724a7babef496f6360cb5b3e89b95c80b46ae55464a65276d209b3097108f5ad61f5acc9e6f2f2f4038e3d0d44822ef3a5aa4fb1d341f5e81863082804`

## 0.8.10-tp.1 (2026-09-09)

- Tarball: `vendor/pot-cli-0.8.10-tp.1.tgz` (superseded; not shipped)
- Upstream base: pot-cli 0.8.10
- Changes:
  - `appendReasoningNote` — no JS `undefined + note` prefix
  - `recoverCiteableQuote` / `extractMandateVerbatimQuote` — MCP
    `Principal mandate (verbatim quote):` span when the LLM omits quote
  - `coerceQuote` rejects the strings `"undefined"` / `"null"`
  - Provenance path uses `recoverCiteableQuote` before `PROV_FAIL_01`

sha512 (hex):
`ca96d9c03ec6f584cd3a4936ff7dcba7d0e372ef4efa5161f63f1bbefd8ab3434f3c4bba9de0e6602d2664a42af2c6bba36c43f7aa9073f7987653132e45bd95`

## Sentinel step diagnostics (branch diag/step-diagnostics-logging, rebased on main 67c9b333 = #143, refs BUI-17)

Diagnostics only. `scripts/apply-pot-cli-patches.mjs` copies
`vendor/pot-cli-0.8.13/sentinel-step-diag.js` to
`node_modules/pot-cli/dist/plan/` and inserts read-only capture points in
`evaluateItem` (`graded-support-evaluator.js`):

- per step, the model score and the score-band predicate before the quote
  check (provenance + score floors), a coded quote-check result
  (`valid` | `invalid_span` | `missing` | `recovered` | `too_short` |
  `not_applicable`) and the score and predicate after it;
- per model, that model's own verdict after its quote check.

The records are stored in a WeakMap keyed by object identity of the returned
ItemResult (globalThis + Symbol.for, shared by both copies of the module).
No quote, reasoning, prompt or evidence text is stored. The inserted code does
not assign to any evaluator variable that feeds scoring or verdicts.

Composition with the Tier-1 patch (#143): the Tier-1 provenance skip is
structural (`if (isTier1VerifiedStep(ev))\n            return ev;`). The
diagnostics record for a Tier-1 reject is inserted before the comment that
precedes that skip, so the Tier-1 skip block stays byte-identical and the
postinstall self-check ("Tier-1 provenance exemption is not structural") and
the runtime integrity signatures still match.

Hash guard: the evaluator must be the pinned pre-patch build
(`6dced9e958dae53f7c294e9bfe194bb45436594f2446be8e4613bd2e0c2715e1`, main
67c9b333 with the Tier-1 patch) before the diagnostics patch, and the pinned
post-patch build
(`31e7864228cc46c0d8222ef71857bd86d92abb5aca99ce0da7e97cff410d1026`) after it;
otherwise postinstall exits 1. The preview HEAD probe reports the sha256 of
the resolved evaluator, so on this branch it reports `31e78642…`.
