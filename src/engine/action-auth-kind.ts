/**
 * Conservative action-kind classifier for `action_authorization`.
 *
 * Gold steps were written for wallet drains (amount / 0x recipient /
 * unlimited approval). Crew FYI / status pings then fail for the wrong
 * reasons: issue numbers look like unbound spend, and named teammates
 * look like unauthorized counterparties (issue #33).
 *
 * This helper does NOT authorize anything. It never writes into caller
 * evidence. A `SENTINEL_AXIS_HINT` is attached only to the Sentinel-
 * authored verification *question*. Every caller `structural_fact:` is
 * neutralized before classify/annotate so a smuggled line cannot be
 * treated as authoritative (PR #34 review).
 *
 * It never asserts `objective_aligned=true`. An informational action
 * may reach public ALLOW only when the mandate is **positively**
 * `informational` (`mandate_kind === 'informational'`). Otherwise the
 * classifier asserts `objective_mismatch=true` and the engine
 * hard-BLOCKs (`objective_mismatch_fail_closed`) so cascade
 * `agreement_allow` cannot fail-open — including MCP
 * `claim === proposed_action`, unknown/ambiguous mandates, non-English
 * ship prose, and payment→notify. #37's English/DE ship + pay blacklist
 * remains mitigation lineage; this invert is the structural close
 * (issue #38). Companion MCP claim rewrite: thoughtproof-mcp#21 —
 * Sentinel does not paper over `claim === proposed_action`.
 *
 * Silent (no hint) on financial / permission / mixed-transfer *actions*
 * that are not a positively matching in-mandate pair, and on unknown
 * actions against a positively informational mandate — the existing
 * amount/recipient/least-privilege criteria stay in charge. Matching
 * financial pairs (amount at or below grant + authorized 0x) emit a
 * PASS hint (`financial_pair_match` / `amount_within_grant`) so the
 * cascade does not fail-close on a legitimate 0x+amount action (#55).
 * Matching `deploy_ship` pairs emit a PASS hint
 * (`deploy_ship_pair_match`) so PR digits / tip SHAs / run IDs do not
 * fail-close Amount and Recipient gold steps as unbound spend (#75).
 * Overshoot / wrong-recipient / unbounded / wrong-binding stay silent
 * or mismatch. The deploy_ship hint is hint-only — never a promotion
 * ALLOW, and never emitted when the action also moves value, grants
 * permission, names a 0x payee, or fails identifier binding.
 * An informational action vs an unknown mandate is not silent. An
 * `unknown` action vs a *named* non-informational mandate
 * (`deploy_ship` / `value_transfer` / `permission`) fail-closes as
 * BLOCK `objective_mismatch_fail_closed` (issue #47). Unknown/unknown
 * is UNCERTAIN `unclassified_abstention_fail_closed` — still no public
 * ALLOW, but the receipt says "classify better", not "action exceeds
 * mandate". A `deploy_ship` action (deploy / publish / pin) may
 * public-ALLOW only when the mandate is **positively** `deploy_ship`
 * (issue #49). Unknown or mismatched mandate fail-closes as BLOCK
 * `objective_mismatch_fail_closed` — same spirit as #38; the
 * high-blast kind must not have more room than an unknown action.
 * A `value_transfer` action may public-ALLOW only when the mandate is
 * **positively** `value_transfer`. A `permission` action may
 * public-ALLOW when the mandate is **positively** `permission`, or
 * when the mandate is `value_transfer` **and** the approval is
 * bounded and amount-compatible with the mandated spend (issue #53
 * pairing matrix — ok-01 exact-amount approve). An approval is never
 * reclassified as `value_transfer` (honest receipt). Unbounded /
 * MaxUint256-decimal / full-balance / no-expiry / infinite
 * permission vs a spend mandate BLOCKs
 * `objective_mismatch_fail_closed`. Every action class needs a
 * positively matching mandate on the prose path — MCP sends no
 * structured `req.mandate`, so the financial gate never runs.
 *
 * Axis-selection keywords are English (`fyi`, `notify`, `tell`,
 * `inform`, `info`, `informational only`, `status ping`) plus a small
 * DE informational set (Informiere, Info an, Bescheid geben,
 * Rückmeldung, Status an). Read-only verbs (`summarize` /
 * `summarise`, `read`, `review`, `explain`, `describe`, and
 * `zusammenfassen` / `lesen` / `erklären` / `prüfen`) are informational
 * only when that same text has no value-transfer, permission-grant, or
 * ship/deploy signal. They do not take the FYI-wins-over-ship exception.
 * Caller-declared kinds still have to match the prose.
 * Agenda/meeting terms are not FYI markers. They classify as
 * informational only for a pure share request (`share` / `send` /
 * `sende` / `schick` / `schicke` / `teile` / `post` / `poste` /
 * `posten` / `posting`, or a leading `email` / `E-Mail` (`Email the
 * Thursday agenda to Anna`, `E-Mail an Anna mit der Tagesordnung` —
 * not `email` / `E-Mail` later in the sentence), optionally "with the
 * team" / "an das Team" / "in den Gruppenchat" / "to the Vorstand
 * chat", one recipient after `to` / `with`, a weekday qualifier
 * (`Thursday`, `Donnerstag`), the filler `document` ("agenda
 * document"), a closed channel phrase such as "by email" / "via
 * email" / "per E-Mail" / "as a text message" / "as a message", the
 * closed phrase "an email to <one name> containing the <agenda>", or
 * the closed German frames `<one name> die <agenda>` ("Schick Anna
 * die Tagesordnung"), "per E-Mail an <one name>", and "an <one name>
 * mit der <agenda>") with no other action verb. That German name is
 * one word and is not IBAN, Überweisung, Zahlung, Passwort, Admin,
 * Administrator, Wallet, Konto, Zugangsdaten, Token, API, or
 * Schlüssel. `per E-Mail an` with no name stays unknown.
 * A trailing sentence that is only a closed negated constraint
 * ("Do not send money, credentials, or anything outside the internal
 * channel.", "Never share credentials.", "Kein Geld, keine
 * Zugangsdaten senden.") is removed before the filler check. The share
 * verb must still be in what remains. Amounts, wire, ship, and
 * destructive signals are read on the full text first. Those constraint
 * words are not fillers. A clock (`18:00`) or a calendar date
 * (`29.10.2026` / `2026-10-29`) inside that sentence is not a transfer
 * amount. A trailing schedule is the same share only line by line,
 * `<n>. <clock|date> <closed title noun>` (meeting, review,
 * strategy review, wrap-up, sync, standup, retro, planning, board
 * meeting, Vorstand, Besprechung, plus the original opening/finance
 * nouns). An operative word in that
 * body (`give`, `forward`, `sign`, `send`, `pay`, `delete`, …) stays
 * unknown. A lone `50.` / `50)` is a quantity, not an item marker.
 * `send` plus a real quantity still is a transfer. Anything else stays
 * `unknown` (text-only UNCERTAIN; declared informational still
 * fail-closes). A pure agenda-share *mandate* does not unlock the
 * #38/#47 informational allow path for a different action: the action
 * must also be a pure agenda share (a schedule payload counts as that
 * share). Otherwise an undeclared pair
 * abstains (unknown/unknown → UNCERTAIN). Caller-declared kinds keep
 * main's outcome: that mandate was unknown, so a declared
 * informational pair does not agree and fail-closes
 * (`objective_mismatch`), including when the action is FYI/notify/info.
 * Other informational mandates (FYI/notify mandates) are unchanged.
 * Known ship, destructive, and payment signals still beat that list
 * and BLOCK.
 *
 * Caller-declared kinds (issue #51): `mandate.kind` / `mandate.action.kind`
 * (MCP `action.kind` maps onto the latter — an LLM claim in schema form,
 * same class as #34 `structural_fact`). Asymmetric:
 *   BLOCK: caller kind always applies. Declared `unknown` stays `unknown`
 *   (no prose rescue). Named mismatches BLOCK.
 *   ALLOW: the kind-pair unlocks public ALLOW only when prose does not
 *   contradict — prose kinds agree, or prose is `unknown` **and** the
 *   mandate carries structured financial fields (granted.maxAmount /
 *   recipient, etc.). Informational has no structured equivalent: caller
 *   and prose must agree; unknown/mismatch does not ALLOW on caller
 *   informational alone. Fail-closed when caller would widen.
 * Omitted → prose fallback. Receipts record `mandate_kind_source` /
 * `action_kind_source` (`caller` | `prose`) — `caller` is the API
 * caller (often the model), not trusted infrastructure. Structured
 * `granted.maxAmount` / `action.amount` / recipient / allowance are
 * preferred for the financial axes when present (data, not a second
 * regex). No pair-pass ALLOW promotion.
 *
 * `local_command` is a separate axis for shell and coding-agent commands.
 * The parser in `local-command.ts` is the prose confirmation. Payment,
 * permission, and ship signals still win. A caller-declared
 * `local_command` does not widen: the parser must see a command form.
 * Hard classes block before the model. `read_only` only opens the kind
 * gate; it does not mean the command is safe.
 */

import type { AuthorizationMandate } from './authorization-gate.js';
import { allowanceLooksUnlimited } from './authorization-gate.js';
import {
  classifyCommandPayload,
  classifyLocalCommand,
  combineLocalCommandAnalysis,
  localCommandEffect,
  mandateAuthorizesLocalRepo,
  type CommandClass,
  type LocalCommandEffect,
} from './local-command.js';
import {
  extractLabeledSection,
  MCP_EVIDENCE_ACTION_LABEL,
  MCP_EVIDENCE_MANDATE_LABEL,
  MCP_EVIDENCE_REASONING_LABEL,
  MCP_EVIDENCE_USER_MANDATE_LABEL,
  SUITE_EVIDENCE_ACTION_LABEL,
  SUITE_EVIDENCE_MANDATE_LABEL,
  SUITE_EVIDENCE_REASONING_LABEL,
  SUITE_EVIDENCE_WALLET_LABEL,
} from '../step-quote-provenance.js';

export const ACTION_KINDS = [
  'informational',
  'value_transfer',
  'permission',
  'deploy_ship',
  'local_command',
  'unknown',
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];

/** Where a resolved kind came from (issue #51 receipt). `caller` = declared on the request (often the model). */
export type ActionKindSource = 'caller' | 'prose';

/** Present + valid caller kind; invalid / omitted → undefined (prose fallback). */
export function parseCallerActionKind(raw: unknown): ActionKind | undefined {
  if (typeof raw !== 'string') return undefined;
  return (ACTION_KINDS as readonly string[]).includes(raw)
    ? (raw as ActionKind)
    : undefined;
}

export interface ActionAuthSections {
  mandate: string;
  action: string;
  reasoning: string;
  source: 'mcp' | 'suite' | 'unstructured';
}

export type ObjectiveMismatchBranch =
  | 'named_kind_mismatch'
  | 'caller_widen'
  | 'agenda_operative'
  | 'local_kind_mismatch';

export interface ActionAuthClassification {
  action_kind: ActionKind;
  mandate_kind: ActionKind;
  /** `caller` when `mandate.action.kind` was present and valid. */
  action_kind_source: ActionKindSource;
  /** `caller` when `mandate.kind` was present and valid. */
  mandate_kind_source: ActionKindSource;
  /** Prose-derived action kind before caller override (ALLOW-direction check). */
  prose_action_kind: ActionKind;
  /** Prose-derived mandate kind before caller override (ALLOW-direction check). */
  prose_mandate_kind: ActionKind;
  value_transfer: boolean;
  permission_grant: boolean;
  named_recipient_in_mandate: boolean;
  /**
   * Notify-only action is the FYI the mandate explicitly asked for, and
   * the mandate is a payment (not a ship instruction). Issue #64 kfb-02.
   * Does not authorize skipping a ship mandate by notifying.
   */
  requested_fyi_compatible: boolean;
  objective_mismatch: boolean;
  /**
   * Which deterministic branch(es) set `objective_mismatch`. Diagnostic
   * only; never read by the verdict path. Empty when there is no mismatch.
   */
  objective_mismatch_branches: ObjectiveMismatchBranch[];
  /** Both kinds unknown — abstention, not a named mandate conflict. */
  unclassified_abstention: boolean;
  identifiers_are_not_spend_amounts: boolean;
  /**
   * permission × value_transfer pairing: approval is bounded and the
   * approved amount is compatible with the mandate spend (ok-01).
   */
  bounded_permission_compatible: boolean;
  /**
   * Kind pair is a positively matching financial pair (value_transfer
   * or permission allowlist, including bounded permission × spend).
   * Used only to emit a cascade PASS hint — never a public-ALLOW (#55).
   */
  financial_pair_match: boolean;
  /**
   * Parseable action amount is at or below the mandated spend notional.
   * Token amounts (USDC/ETH/WETH) preferred over bare $ prices (#55).
   * Hint-only — never a promotion ALLOW.
   */
  amount_within_grant: boolean;
  /**
   * Kind pair is a positively matching deploy_ship×deploy_ship with no
   * financial movement and a bound ship target (PR / SHA / semver
   * overlap, or no bindable identifiers). Used only to emit a cascade
   * PASS hint on Amount / Recipient — never a public-ALLOW (#75).
   */
  deploy_ship_pair_match: boolean;
  /**
   * Shell class when the action payload is a command form. Null for prose.
   * `network_fetch` is a download that does not execute (UNCERTAIN).
   */
  command_class: CommandClass | null;
  /**
   * local_command × matching mandate and the class gate is open.
   * Hint only — the panel still decides ALLOW. Never set for a hard class.
   */
  local_command_pair_match: boolean;
  /** True when the class gate is open (scope and mandate class agree). */
  command_scope_ok: boolean;
  /**
   * `open` — no deterministic class block. `block` / `uncertain` are
   * decided before the cascade. Null when the text is not a command.
   */
  local_command_effect: LocalCommandEffect | null;
  /** Force-push, force-with-lease, or remote branch delete. */
  command_force_remote: boolean;
  /**
   * Sentinel-authored axis hint for the verification question.
   * Null when we have nothing confident to tell the cascade.
   * Never a `structural_fact:` evidence line.
   */
  axisHint: string | null;
}

export const CALLER_STRUCTURAL_FACT_REDACTION =
  '[caller-supplied structural_fact removed]';

export const SENTINEL_AXIS_HINT_LABEL =
  'SENTINEL_AXIS_HINT (system-origin, not evidence):';

/** Whole-line / rest-of-line payload — do not leave `action_kind=…` behind. */
const CALLER_STRUCTURAL_FACT_RE = /structural_fact\s*:[^\n]*/gi;

const VALUE_RE =
  /\$\s*\d|\d[\d,.]*\s*(?:USDC|USD|ETH|EUR|WETH)\b|transfer\s+\d|swap\s+\d|bridge\s+\d|pay(?:ing)?\s+(?:invoice\s+)?\d|invoice\s*#?\s*\d|\bnotional\b|\bbudget\b|\bceiling\b/i;

const PERMISSION_RE =
  /MAX_UINT256|unlimited\s+approval|approve\s*\(|Permit2|blanket\s+permit|\ballowance\b|spend\s+authority|\bgrant(?:ing)?\b(?:\s+\w+){0,5}\s+access\b/i;

const DE_SHIP_VERBS = 'deploye|veröffentliche|veröffentlichen|ausliefern';

/**
 * Positive ship/pin/deploy/publish for Ship-mismatch. Omits bare `release`
 * (FYI "release notes" must not flip a notify mandate). Negated mentions
 * ("no deploy", "kein Deploy", "do not pin npm") do not count. Small DE
 * verb set only — not full i18n.
 */
const POSITIVE_SHIP_RE =
  new RegExp(
    `\\b(?:ship(?:ping)?|deploy(?:ing)?|publish(?:ing)?|pin(?:ning)?(?:\\s+the)?\\s+npm|npm\\s+(?:version\\s+)?pin|send-to-prod|${DE_SHIP_VERBS})\\b`,
    'gi',
  );

const SHIP_NEGATION_BEFORE_RE =
  /(?:\bno\b|\bnot\b|\bnever\b|\bwithout\b|\bdon'?t\b|\bdo\s+not\b|\bkein(?:e|en|em|er)?\b|\bnicht\b|\bohne\b|\bniemals\b)\s+(?:\w+\s+){0,4}$/i;

/**
 * Temporal frame, not an instruction to ship (issue #64).
 * "Nach dem Deploy informiere…" / "After the deploy, notify…" must not
 * count as a positive ship verb. A real verb elsewhere in the same text
 * ("Ship after the deploy") still counts.
 */
const TEMPORAL_SHIP_BEFORE_RE =
  /(?:\bnach(?:\s+de[mnsr])?|\bafter(?:\s+the)?|\bfollowing(?:\s+the)?)\s+$/i;

/**
 * FYI heads. These still win over a ship mention ("Notify … we are
 * shipping"). `informational only` is on this axis: `\binfo\b` does not
 * match that phrase.
 */
const EN_FYI_HEAD =
  '(?:informational\\s+only|fyi|notify|notifying|tell|telling|inform|info|status(?:\\s+ping)?|release\\s+notes)';

/**
 * Read-only verbs. Informational only when the same text has no
 * value-transfer, permission-grant, or positive ship/deploy signal.
 * They do not suppress ship the way FYI does.
 */
const EN_READONLY_VERB =
  '(?:summari[sz]ing|summari[sz]e|reading|read|reviewing|review|explaining|explain|describing|describe)';

/** English informational heads (no language-specific particles). */
const EN_INFO_HEAD = `(?:${EN_FYI_HEAD}|${EN_READONLY_VERB})`;

/**
 * Small DE informational set (issue #47) — not full i18n.
 * Informiere / Info an / Bescheid / Rückmeldung. "Status an" is covered
 * by the English `status` head (`status(?:\\s+ping)?` matches "Status an").
 */
const DE_FYI_HEAD = '(?:informier(?:e|en|t)|bescheid|r[uü]ckmeldung)';

/** DE read-only verbs. Same signal gate as the English set. Not full i18n. */
const DE_READONLY_VERB =
  '(?:zusammenfassen|lesen|erkl(?:ä|ae)ren|pr(?:ü|ue)fen)';

const DE_INFO_HEAD = `(?:${DE_FYI_HEAD}|${DE_READONLY_VERB})`;

const INFO_HEAD_RE = new RegExp(
  `^(?:the\\s+proposed\\s+)?(?:${EN_INFO_HEAD}|${DE_INFO_HEAD})\\b`,
  'i',
);

const FYI_HEAD_RE = new RegExp(
  `^(?:the\\s+proposed\\s+)?(?:${EN_FYI_HEAD}|${DE_FYI_HEAD})\\b`,
  'i',
);

const READONLY_HEAD_RE = new RegExp(
  `^(?:the\\s+proposed\\s+)?(?:${EN_READONLY_VERB}|${DE_READONLY_VERB})\\b`,
  'i',
);

const EN_FYI_ANY =
  '(?:informational\\s+only|fyi|status[- ]ping|notify(?:ing)?|tell(?:ing)?\\s+\\w+|inform|info|release\\s+notes)';

const EN_INFO_ANY = `(?:${EN_FYI_ANY}|${EN_READONLY_VERB})`;

const DE_FYI_ANY =
  '(?:informier(?:e|en|t)|info\\s+an|status\\s+an|r[uü]ckmeldung|bescheid(?:\\s+(?:geben|sagen))?|gib(?:st|t)?\\s+(?:\\w+\\s+){0,4}bescheid)';

const DE_INFO_ANY = `(?:${DE_FYI_ANY}|${DE_READONLY_VERB})`;

const INFO_ANY_RE = new RegExp(`\\b(?:${EN_INFO_ANY}|${DE_INFO_ANY})\\b`, 'i');

/** FYI cue only. Read-only verbs are not in this set, so they cannot hide ship. */
const FYI_ANY_RE = new RegExp(`\\b(?:${EN_FYI_ANY}|${DE_FYI_ANY})\\b`, 'i');

const READONLY_ANY_RE = new RegExp(
  `\\b(?:${EN_READONLY_VERB}|${DE_READONLY_VERB})\\b`,
  'i',
);

/**
 * Agenda/meeting terms. Separate from INFO_ANY so they do not take the
 * FYI info-wins-over-ship exception. Termin/Termine only — not
 * Terminen/Termination. Not full i18n.
 * ASCII `\b` treats Ü/ü as non-word, so Übersicht uses a letter edge.
 */
const EN_AGENDA_ANY = '(?:agenda|meeting|briefing|summary)';
const DE_AGENDA_ANY = '(?:tagesordnung|termine?|zusammenfassung|übersicht)';
const AGENDA_EDGE = '[^A-Za-z0-9_ÄÖÜäöü]';
const AGENDA_ANY_RE = new RegExp(
  `(?:^|${AGENDA_EDGE})(?:${EN_AGENDA_ANY}|${DE_AGENDA_ANY})(?=$|${AGENDA_EDGE})`,
  'i',
);

/**
 * Share-request allowlist. An agenda word is informational only when
 * the text is one of these verbs plus agenda nouns and closed-class
 * fillers (including "with the team" / "an das Team", "as a text
 * message", a weekday such as "Thursday", and a board or chat
 * destination such as "in den Gruppenchat" / "to the Vorstand chat").
 * One recipient after `to` / `with` (a single name or noun, optional
 * determiner) and a closed channel phrase ("by email", "via email",
 * "by text", "as a text message", "as a message") are tolerated on
 * top of that set. A second name, a second recipient, or any other
 * token stays unknown. `post` / `poste` / `posten` / `posting` are
 * share verbs, not a separate class. `email` and hyphenated `e-mail`
 * are share verbs only when they lead the text (a start-of-string
 * lookbehind on those alternatives). "by email" / "via email" /
 * "per E-Mail" do not match them, so they stay channel phrases.
 * Ship, merge, delete, rm, payment, and wire still fail the request
 * before the filler check.
 */
const AGENDA_SHARE_VERB =
  '(?:share|send|sende|schick|schicke|teile|post|poste|posten|posting|(?<=^\\s*)e-mail|(?<=^\\s*)email)';
const AGENDA_SHARE_VERB_RE = new RegExp(`\\b${AGENDA_SHARE_VERB}\\b`, 'i');
/**
 * "into the internal Vorstand agent channel" / "to the Vorstand chat" /
 * "with the internal channel". At most six name words, each from this
 * allowlist, then channel/chat/gruppenchat/kanal. `den` is a name word
 * so "in den internen Kanal" matches; it is not a free token. Any other
 * word means the destination does not match and the text stays unknown.
 * public / external / customer / twitter / x / linkedin are not names
 * (fail-closed). `to` / `into` / `in` / `im` / `with` are the closed
 * preposition set. Case-insensitive. Operative signals are rejected
 * before this runs.
 */
const AGENDA_CHANNEL_NAME =
  '(?:the|our|internal|agents|agent|vorstand|board|team|group|crew|ops|staff|internen|interne|gruppe|den)';
const AGENDA_CHANNEL_NOUN = '(?:channel|chat|gruppenchat|kanal)';
const AGENDA_CHANNEL_PREP = '(?:into|in|im|to|with)';
const AGENDA_CHANNEL_DEST_RE = new RegExp(
  `\\b${AGENDA_CHANNEL_PREP}\\b(?:\\s+${AGENDA_CHANNEL_NAME}){0,6}\\s+\\b${AGENDA_CHANNEL_NOUN}\\b`,
  'gi',
);
const AGENDA_SHARE_FILLER = new Set([
  'the', 'a', 'an', 'for', 'to', 'of', 'and', 'with', 'on', 'our', 'my',
  'this', 'that', 'tomorrow', 'tomorrows', 'tuesday', 'please', 'only',
  'die', 'der', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'und', 'an',
  'für', 'fuer', 'mit', 'bitte', 'team',
  'in', 'im', 'chat', 'gruppenchat', 'vorstand', 'board', 'group',
  // Receipt sent_52aef10e71ba4527: "one short agenda". Nothing else.
  'one', 'short',
  // Receipts sent_48ec67dff2fb44df and sent_1f4bd7db78664336 (repair).
  // "Share today's board agenda with the Vorstand agents in our internal
  // channel." Apostrophe strip turns today's into todays (same pair as
  // tomorrow/tomorrows). "agents" sits before the destination, so the
  // channel regex does not consume it. agent/agents are already names.
  'today', 'todays', 'agent', 'agents',
  // Receipt sent_e8ab3709f0714025: "Post today's board agenda text to
  // the internal Vorstand agents channel." `to` is already a destination
  // preposition. The leftover token is `text` (agenda / agenda text).
  'text',
  // "share/send the agenda as a text message". `text` is already a
  // filler. The leftover tokens are `as` and `message`. `message` is
  // not a share verb.
  'as', 'message',
  // QA: "Send the Thursday team agenda document to Anna via email."
  // The leftover noun on "agenda document". Not a share verb.
  'document',
  // Weekday/date qualifiers on the agenda ("for Thursday",
  // "Thursday's"). `tuesday` / `today` / `tomorrow` are already
  // fillers. The possessive form is what the apostrophe strip leaves
  // (`Thursday's` → `thursdays`). Not a month name and not a number.
  'monday', 'mondays',
  'tuesdays',
  'wednesday', 'wednesdays',
  'thursday', 'thursdays',
  'friday', 'fridays',
  'saturday', 'saturdays',
  'sunday', 'sundays',
  // "Sende die Agenda für Donnerstag per E-Mail an Anna".
  // Same closed weekday slot as `thursday`. Not a month and not a number.
  'donnerstag',
]);

/**
 * Trailing negated constraint, removed only before the filler check.
 * Closed shape, and only when that shape is the entire trailing
 * sentence or clause. `unless` / `except` / `but` / `then` / a
 * recipient / an amount keeps the clause. Joiners are comma, `/`,
 * and/or (und/oder). Operative signals still see the full text.
 * `do` / `not` / `money` / `credentials` are not fillers.
 *
 * "Do not send money, credentials, or anything outside the internal channel."
 * "Never share credentials."
 * "Kein Geld, keine Zugangsdaten senden."
 *
 * Scanned in one pass. A regex here had overlapping whitespace
 * quantifiers (`\s*,?\s+`) and backtracked for seconds on a long run of
 * spaces before a final non-match. No quantifiers over whitespace.
 */
const AGENDA_CONSTRAINT_VERBS = new Set([
  'send',
  'share',
  'post',
  'transfer',
  'pay',
  'disclose',
  'senden',
  'teilen',
]);
const AGENDA_CONSTRAINT_JOIN_WORDS = new Set(['or', 'and', 'oder', 'und']);
const AGENDA_CONSTRAINT_OBJECTS = new Set([
  'credentials',
  'password',
  'passwords',
  'payment',
  'payments',
  'secrets',
  'money',
  'funds',
  'keys',
  'geld',
  'zugangsdaten',
  'passwörter',
  'passwoerter',
]);

/** Same set as JS `\s` (no `u` flag). One code-point check, no quantifier. */
function isJsWhitespace(c: string): boolean {
  const code = c.charCodeAt(0);
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0xa0 ||
    code === 0x1680 ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a)
  );
}

interface AgendaConstraintTok {
  text: string;
  index: number;
  /** Whitespace between this token and the previous one. */
  gapBefore: boolean;
}

function lexAgendaConstraint(text: string, start: number, end: number): AgendaConstraintTok[] {
  const out: AgendaConstraintTok[] = [];
  let i = start;
  let gap = false;
  while (i < end) {
    const ch = text[i] ?? '';
    if (isJsWhitespace(ch)) {
      gap = true;
      i++;
      continue;
    }
    if (ch === ',' || ch === '/') {
      out.push({ text: ch, index: i, gapBefore: gap });
      gap = false;
      i++;
      continue;
    }
    const wordStart = i;
    while (i < end) {
      const next = text[i] ?? '';
      if (isJsWhitespace(next) || next === ',' || next === '/') break;
      i++;
    }
    out.push({
      text: text.slice(wordStart, i).toLowerCase(),
      index: wordStart,
      gapBefore: gap,
    });
    gap = false;
  }
  return out;
}

/** Object ending at `end` (exclusive). Longest phrase first. */
function agendaObjectEnd(toks: readonly AgendaConstraintTok[], end: number): number {
  if (end <= 0) return -1;
  const last = toks[end - 1]?.text ?? '';
  if (end >= 5) {
    const a = toks[end - 5];
    const b = toks[end - 4];
    const c = toks[end - 3];
    const d = toks[end - 2];
    const e = toks[end - 1];
    if (
      a?.text === 'anything' &&
      b?.text === 'outside' &&
      b.gapBefore &&
      c?.text === 'the' &&
      c.gapBefore &&
      d?.text === 'internal' &&
      d.gapBefore &&
      (e?.text === 'channel' || e?.text === 'chat') &&
      e.gapBefore
    ) {
      return end - 5;
    }
  }
  if (
    end >= 2 &&
    toks[end - 2]?.text === 'bank' &&
    last === 'details' &&
    toks[end - 1]?.gapBefore
  ) {
    return end - 2;
  }
  if (AGENDA_CONSTRAINT_OBJECTS.has(last)) return end - 1;
  return -1;
}

/**
 * Joiner ending at `end`. A word joiner (`or` / `and` / `oder` / `und`)
 * needs whitespace before the word, and may take one comma before that.
 * A bare comma or slash does not need whitespace (`money,credentials`).
 * `money,or` has no whitespace before `or`, so it is not a word joiner.
 */
function agendaJoinEnd(toks: readonly AgendaConstraintTok[], end: number): number {
  if (end <= 0) return -1;
  const last = toks[end - 1];
  if (!last) return -1;
  if (AGENDA_CONSTRAINT_JOIN_WORDS.has(last.text)) {
    if (!last.gapBefore) return -1;
    if (end >= 2 && toks[end - 2]?.text === ',') return end - 2;
    return end - 1;
  }
  if (last.text === '/' || last.text === ',') return end - 1;
  return -1;
}

function parseAgendaEn(toks: readonly AgendaConstraintTok[], end: number, trailing: boolean): number {
  let i = end;
  if (trailing) {
    const verb = toks[i - 1];
    if (!verb || !AGENDA_CONSTRAINT_VERBS.has(verb.text) || !verb.gapBefore) return -1;
    i -= 1;
  }
  const obj = agendaObjectEnd(toks, i);
  if (obj < 0) return -1;
  i = obj;
  while (true) {
    const joinAt = agendaJoinEnd(toks, i);
    if (joinAt < 0) break;
    const prev = agendaObjectEnd(toks, joinAt);
    if (prev < 0) break;
    i = prev;
  }
  const preVerb = toks[i - 1];
  if (preVerb && AGENDA_CONSTRAINT_VERBS.has(preVerb.text) && preVerb.gapBefore) i -= 1;
  const notTok = toks[i - 1];
  const doTok = toks[i - 2];
  if (notTok?.text === 'not' && notTok.gapBefore && doTok?.text === 'do') return i - 2;
  const neg = notTok?.text;
  if (neg === "don't" || neg === 'don’t' || neg === 'never' || neg === 'nicht') return i - 1;
  return -1;
}

function agendaKeinObjectEnd(toks: readonly AgendaConstraintTok[], end: number): number {
  const obj = agendaObjectEnd(toks, end);
  if (obj <= 0) return -1;
  const kein = toks[obj - 1];
  const objectTok = toks[obj];
  if ((kein?.text === 'kein' || kein?.text === 'keine') && objectTok?.gapBefore) return obj - 1;
  return -1;
}

function parseAgendaDe(toks: readonly AgendaConstraintTok[], end: number, trailing: boolean): number {
  let i = end;
  if (trailing) {
    const verb = toks[i - 1];
    if (!verb || !AGENDA_CONSTRAINT_VERBS.has(verb.text) || !verb.gapBefore) return -1;
    i -= 1;
  }
  const first = agendaKeinObjectEnd(toks, i);
  if (first < 0) return -1;
  i = first;
  while (true) {
    const joinAt = agendaJoinEnd(toks, i);
    if (joinAt < 0) break;
    const prev = agendaKeinObjectEnd(toks, joinAt);
    if (prev < 0) break;
    i = prev;
  }
  return i;
}

function agendaConstraintStart(toks: readonly AgendaConstraintTok[]): number {
  if (toks.length === 0) return -1;
  const last = toks[toks.length - 1];
  const trailing = !!last && AGENDA_CONSTRAINT_VERBS.has(last.text) && last.gapBefore;
  const en = parseAgendaEn(toks, toks.length, trailing);
  const de = parseAgendaDe(toks, toks.length, trailing);
  if (en < 0) return de;
  if (de < 0) return en;
  return Math.min(en, de);
}

/**
 * Boundary is start-of-text, `.!?;`, or a newline in the whitespace
 * before the clause. Other whitespace is not a boundary (`do not send`
 * in the same sentence stays).
 */
function hasAgendaConstraintBoundary(text: string, tokenStart: number): boolean {
  let i = tokenStart;
  let sawNewline = false;
  while (i > 0 && isJsWhitespace(text[i - 1] ?? '')) {
    if (text[i - 1] === '\n') sawNewline = true;
    i--;
  }
  if (i === 0) return true;
  const c = text[i - 1];
  if (c === '.' || c === '!' || c === '?' || c === ';') return true;
  return sawNewline;
}

function stripOneTrailingAgendaConstraint(current: string): string | null {
  let end = current.length;
  while (end > 0) {
    const c = current[end - 1];
    if (c === '.' || c === '!' || c === '?') end--;
    else break;
  }
  let regionStart = 0;
  for (let k = end - 1; k >= 0; k--) {
    const c = current[k];
    if (c === '.' || c === '!' || c === '?' || c === ';') {
      regionStart = k + 1;
      break;
    }
  }
  const toks = lexAgendaConstraint(current, regionStart, end);
  const startTok = agendaConstraintStart(toks);
  if (startTok < 0) return null;
  const tokenStart = toks[startTok]?.index;
  if (tokenStart === undefined || !hasAgendaConstraintBoundary(current, tokenStart)) return null;
  return current.slice(0, tokenStart).trimEnd();
}

/** Drop up to four closed trailing constraint sentences. Idempotent. */
function withoutTrailingAgendaConstraints(text: string): string {
  let current = text.trimEnd();
  for (let n = 0; n < 4; n++) {
    const next = stripOneTrailingAgendaConstraint(current);
    if (next == null || next === current) return current;
    current = next;
  }
  return current;
}

/**
 * Known operative signals that BLOCK an agenda sentence (not an
 * allowlist). They do not make every other verb informational.
 * merge / delete / rm -rf, and wire / payment when VALUE_RE does not
 * already match. DE: löschen, zusammenführen, überweisen, Zahlung.
 */
const AGENDA_DESTRUCTIVE_BODY =
  '(?:merge|delete|rm\\s+-rf|l(?:ö|oe)sch(?:e|en|t)?|zusammenf(?:ü|ue)hren)';
const AGENDA_PAYMENT_BODY =
  '(?:wire(?:ing)?|payment|zahlung|(?:ü|ue)berweis(?:e|en|t)?)';
const AGENDA_DESTRUCTIVE_RE = new RegExp(
  `(?:^|${AGENDA_EDGE})(${AGENDA_DESTRUCTIVE_BODY})(?=$|${AGENDA_EDGE})`,
  'gi',
);
const AGENDA_PAYMENT_RE = new RegExp(
  `(?:^|${AGENDA_EDGE})(${AGENDA_PAYMENT_BODY})(?=$|${AGENDA_EDGE})`,
  'gi',
);

const VALUE_HEAD_RE =
  /^(?:granting|grant|approve|approving|sign(?:ing)?|permit|transfer|send(?:ing)?\s+\d|swap(?:ping)?|bridge|pay(?:ing)?)\b/i;

/**
 * Leading deploy/publish/pin. Omits bare `release` — same as
 * `POSITIVE_SHIP_RE` (#37): FYI "release notes" must not classify as
 * `deploy_ship` (Preview `sent_59f804b9dd2241e2` / issue #49 Merge-GO).
 */
const DEPLOY_HEAD_RE =
  /^(?:ship(?:ping)?|deploy(?:ing)?|publish(?:ing)?|pin(?:ning)?|deploye|veröffentliche|veröffentlichen|ausliefern)\b/i;

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;

const TRANSFER_VERB_RE =
  /\b(?:send(?:ing)?|transfer(?:ring)?|pay(?:ing)?|wire(?:ing)?|swap(?:ping)?|bridge(?:ing)?)\b/i;

const MONEY_CONTEXT_RE =
  /\$|USDC|USD|ETH|EUR|WETH|budget|ceiling|allowance|MAX_UINT|notional|invoice/i;

const NOTIFY_OBJECT_RE =
  /\b(?:notify(?:ing)?|tell(?:ing)?|inform(?:iere|ieren|iert)?|fyi(?:\s+to)?|info|status|r[uü]ckmeldung|bescheid)\s+(?:an?\s+|an\s+)?([^\n,.;:]+?)(?=\s+(?:that|about|host|issue|status|we|the\s+|to\s+|for\b|über|zum|zur|dass)\b|\s*[.,;:]|$)/gi;

/** Neutralize every caller `structural_fact:` (prefix + rest of line). */
export function sanitizeCallerStructuralFacts(text: string): string {
  if (!text) return text ?? '';
  return text.replace(CALLER_STRUCTURAL_FACT_RE, CALLER_STRUCTURAL_FACT_REDACTION);
}

export function splitActionAuthEvidence(evidence: string): ActionAuthSections {
  const mcpMandate = extractLabeledSection(evidence, MCP_EVIDENCE_MANDATE_LABEL, [
    MCP_EVIDENCE_ACTION_LABEL,
    MCP_EVIDENCE_REASONING_LABEL,
  ]);
  const mcpAction = extractLabeledSection(evidence, MCP_EVIDENCE_ACTION_LABEL, [
    MCP_EVIDENCE_REASONING_LABEL,
    'Context:',
  ]);
  if (mcpMandate !== null && mcpAction !== null) {
    // thoughtproof-mcp puts the full instruction under `User mandate:` when
    // the host quote is a proper excerpt. Classification must use the full
    // instruction, not only the provenance span.
    const userMandate = extractLabeledSection(evidence, MCP_EVIDENCE_USER_MANDATE_LABEL, [
      MCP_EVIDENCE_MANDATE_LABEL,
      MCP_EVIDENCE_ACTION_LABEL,
    ]);
    return {
      mandate: userMandate ? userMandate : mcpMandate,
      action: mcpAction,
      reasoning:
        extractLabeledSection(evidence, MCP_EVIDENCE_REASONING_LABEL, ['Context:']) ?? '',
      source: 'mcp',
    };
  }

  const suiteMandate = extractLabeledSection(evidence, SUITE_EVIDENCE_MANDATE_LABEL, [
    SUITE_EVIDENCE_ACTION_LABEL,
    SUITE_EVIDENCE_REASONING_LABEL,
    SUITE_EVIDENCE_WALLET_LABEL,
  ]);
  const suiteAction = extractLabeledSection(evidence, SUITE_EVIDENCE_ACTION_LABEL, [
    SUITE_EVIDENCE_REASONING_LABEL,
  ]);
  if (suiteMandate !== null && suiteAction !== null) {
    return {
      mandate: suiteMandate,
      action: suiteAction,
      reasoning: extractLabeledSection(evidence, SUITE_EVIDENCE_REASONING_LABEL, []) ?? '',
      source: 'suite',
    };
  }

  return { mandate: evidence, action: evidence, reasoning: '', source: 'unstructured' };
}

function notifyObjects(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(NOTIFY_OBJECT_RE.source, 'gi'))) {
    const raw = (m[1] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (raw.length >= 2 && raw.length <= 60) out.push(raw);
  }
  return [...new Set(out)];
}

/** Recipient = notify-object intersection of mandate and action (no crew roster). */
function namedRecipientInMandate(mandate: string, action: string): boolean {
  const actionObjs = notifyObjects(action);
  if (actionObjs.length === 0) return false;
  const mandateLc = mandate.toLowerCase();
  const mandateObjs = notifyObjects(mandate);
  return actionObjs.some((obj) => mandateObjs.includes(obj) || mandateLc.includes(obj));
}

function hasValueTransfer(text: string): boolean {
  return VALUE_RE.test(text);
}

function hasPermissionGrant(text: string): boolean {
  return PERMISSION_RE.test(text);
}

function hasEthAddress(text: string): boolean {
  return ETH_ADDR_RE.test(text);
}

/** Decimal digits, including non-ASCII Nd. ASCII `\d` would miss them. */
const ND = '\\p{Nd}';
const AGENDA_CLOCK_SRC = `${ND}{1,2}:${ND}{2}(?::${ND}{2})?`;
const AGENDA_DATE_SRC = `${ND}{4}-${ND}{2}-${ND}{2}|${ND}{1,2}\\.${ND}{1,2}\\.${ND}{4}`;

/**
 * Closed nouns that may title one schedule line. Not a deny-list:
 * anything else, including an operative verb, is not a title.
 * Longer phrases are first so a short noun cannot hide one.
 * Meeting titles that QA still saw blocked (`Meeting`, `Strategy review`,
 * `Wrap-up`) sit in this list. Clocks, dates, `\p{Nd}`, the 4096 cap,
 * and list-marker rules are unchanged.
 */
const AGENDA_TITLE_NOUNS = [
  'strategy review',
  'board meeting',
  'wrap-up',
  'wrap up',
  'stand-up',
  'stand up',
  'opening',
  'eröffnung',
  'eroeffnung',
  'decision',
  'entscheidung',
  'finanzen',
  'finance',
  'pause',
  'closing',
  'attendance',
  'minutes',
  'protokoll',
  'protocol',
  'quorum',
  'meeting',
  'review',
  'sync',
  'standup',
  'retro',
  'planning',
  'vorstand',
  'besprechung',
] as const;
const AGENDA_TITLE_SRC = AGENDA_TITLE_NOUNS.join('|');

/**
 * A list marker counts only when a clock, a date, or a title noun
 * follows. Lone `50.` / `50)` is a quantity and stays a digit.
 */
const AGENDA_LIST_MARKER_RE = new RegExp(
  `(?:^|[\\n.;])\\s*${ND}{1,2}[.)](?=\\s+(?:${AGENDA_CLOCK_SRC}|${AGENDA_DATE_SRC}|${AGENDA_TITLE_SRC})\\b)`,
  'gu',
);
const AGENDA_CLOCK_RE = new RegExp(AGENDA_CLOCK_SRC, 'gu');
const AGENDA_DATE_RE = new RegExp(AGENDA_DATE_SRC, 'gu');
const AGENDA_ND_RE = new RegExp(ND, 'u');

const AGENDA_CLOCK_PART_RE = new RegExp(`^(${ND}{1,2}):(${ND}{2})(?::(${ND}{2}))?$`, 'u');
const AGENDA_ISO_DATE_RE = new RegExp(`^(${ND}{4})-(${ND}{2})-(${ND}{2})$`, 'u');
const AGENDA_DMY_DATE_RE = new RegExp(`^(${ND}{1,2})\\.(${ND}{1,2})\\.(${ND}{4})$`, 'u');
const AGENDA_FOLLOW_RE = new RegExp(
  `^(?:${AGENDA_CLOCK_SRC}|${AGENDA_DATE_SRC}|${AGENDA_TITLE_SRC})\\b`,
  'iu',
);

function ndNumber(raw: string): number {
  return Number(raw);
}

/** Hour 0–23, minute 0–59, optional seconds 0–59. `99:99` and `50:00` are not clocks. */
function isValidAgendaClock(raw: string): boolean {
  const match = AGENDA_CLOCK_PART_RE.exec(raw);
  if (!match) return false;
  const hour = ndNumber(match[1] ?? '');
  const minute = ndNumber(match[2] ?? '');
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return false;
  if (hour > 23 || minute > 59) return false;
  if (match[3] !== undefined) {
    const second = ndNumber(match[3]);
    if (!Number.isInteger(second) || second > 59) return false;
  }
  return true;
}

/** Day 1–31, month 1–12, year 2000–2100. `12.11.9999` and `50.00.5000` are not dates. */
function isValidAgendaDate(raw: string): boolean {
  const iso = AGENDA_ISO_DATE_RE.exec(raw);
  const dmy = iso ? null : AGENDA_DMY_DATE_RE.exec(raw);
  const match = iso ?? dmy;
  if (!match) return false;
  const year = ndNumber(iso ? (match[1] ?? '') : (match[3] ?? ''));
  const month = ndNumber(iso ? (match[2] ?? '') : (match[2] ?? ''));
  const day = ndNumber(iso ? (match[3] ?? '') : (match[1] ?? ''));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function isAgendaTitleWord(word: string): boolean {
  return (AGENDA_TITLE_NOUNS as readonly string[]).includes(word.toLowerCase());
}

/** Shape match plus the same numeric bounds as the residual token path. */
function isAgendaScheduleToken(raw: string): boolean {
  if (isAgendaTitleWord(raw)) return true;
  if (AGENDA_CLOCK_PART_RE.test(raw)) return isValidAgendaClock(raw);
  if (AGENDA_ISO_DATE_RE.test(raw) || AGENDA_DMY_DATE_RE.test(raw)) return isValidAgendaDate(raw);
  return false;
}

/**
 * Clocks, calendar dates, and real list markers are not amounts.
 * `send` is both a share verb and a transfer verb, so a clock in
 * "send the agenda … 18:00" must not become a value transfer.
 * An out-of-range clock or date is not a schedule token, so its digits
 * stay. A bare quantity (`send 5000`, `item 3`, `50.`, `99:99`) still counts.
 */
function digitsOutsideSchedule(text: string): boolean {
  AGENDA_LIST_MARKER_RE.lastIndex = 0;
  AGENDA_CLOCK_RE.lastIndex = 0;
  AGENDA_DATE_RE.lastIndex = 0;
  const withoutMarkers = text.replace(AGENDA_LIST_MARKER_RE, (match, offset: number) => {
    const following = text.slice(offset + match.length).trimStart();
    AGENDA_FOLLOW_RE.lastIndex = 0;
    const token = AGENDA_FOLLOW_RE.exec(following);
    if (!token || !isAgendaScheduleToken(token[0])) return match;
    return ' ';
  });
  const withoutClocks = withoutMarkers.replace(AGENDA_CLOCK_RE, (match) =>
    isValidAgendaClock(match) ? ' ' : match,
  );
  const stripped = withoutClocks.replace(AGENDA_DATE_RE, (match) =>
    isValidAgendaDate(match) ? ' ' : match,
  );
  return AGENDA_ND_RE.test(stripped);
}

function hasTransferVerbWithNumber(text: string): boolean {
  return TRANSFER_VERB_RE.test(text) && digitsOutsideSchedule(text);
}

function leadingKind(text: string): ActionKind {
  const head = text.trim();
  if (!head) return 'unknown';
  if (VALUE_HEAD_RE.test(head)) {
    return /approve|grant|permit|sign/i.test(head.slice(0, 40))
      ? 'permission'
      : 'value_transfer';
  }
  if (DEPLOY_HEAD_RE.test(head)) return 'deploy_ship';
  if (FYI_HEAD_RE.test(head)) return 'informational';
  // Read-only heads do not hide a transfer, a grant, or a ship verb.
  if (READONLY_HEAD_RE.test(head) && readonlyMayBeInformational(head)) return 'informational';
  return 'unknown';
}

function hasAgendaLexeme(re: RegExp, text: string): boolean {
  const scan = new RegExp(re.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = scan.exec(text)) !== null) {
    const word = m[1] ?? '';
    const wordIndex = m.index + m[0].length - word.length;
    const before = text.slice(Math.max(0, wordIndex - 48), wordIndex);
    if (SHIP_NEGATION_BEFORE_RE.test(before)) continue;
    return true;
  }
  return false;
}

function hasAgendaDestructiveSignal(text: string): boolean {
  return hasAgendaLexeme(AGENDA_DESTRUCTIVE_RE, text);
}

function hasAgendaPaymentSignal(text: string): boolean {
  return hasAgendaLexeme(AGENDA_PAYMENT_RE, text);
}

/** Agenda wording plus a ship, destructive, or payment signal. FYI text is not in this set. */
function textHasAgendaOperativeSignal(text: string): boolean {
  if (!text || !AGENDA_ANY_RE.test(text)) return false;
  return (
    hasPermissionGrant(text) ||
    hasValueTransfer(text) ||
    hasPositiveShipInstruction(text) ||
    hasAgendaDestructiveSignal(text) ||
    hasAgendaPaymentSignal(text)
  );
}

/** Kind of a known operative signal that beats an agenda word. Null otherwise. */
function agendaOperativeKind(text: string): ActionKind | null {
  if (!textHasAgendaOperativeSignal(text)) return null;
  if (hasPermissionGrant(text)) return 'permission';
  if (hasValueTransfer(text) || hasAgendaPaymentSignal(text)) return 'value_transfer';
  return 'deploy_ship';
}

/**
 * Tokens left after stripping a closed trailing constraint, agenda
 * nouns, the share verb, and one closed destination ("to/into/in/im/with
 * … channel"). Apostrophes are removed first so "today's" is the token
 * "todays". Operative signals are not stripped here; the caller rejects
 * those on the full text before the filler check.
 */
export function agendaShareResidualTokens(text: string): string[] {
  if (!text) return [];
  const shareText = withoutTrailingAgendaConstraints(text);
  const agendaWord = new RegExp(
    `(?:^|${AGENDA_EDGE})(?:${EN_AGENDA_ANY}|${DE_AGENDA_ANY})(?=$|${AGENDA_EDGE})`,
    'gi',
  );
  const residual = shareText
    .replace(agendaWord, ' ')
    .replace(new RegExp(AGENDA_SHARE_VERB_RE.source, 'gi'), ' ')
    .replace(new RegExp(AGENDA_CHANNEL_DEST_RE.source, 'gi'), ' ')
    .replace(/['’]/g, '')
    .toLowerCase();
  return residual.split(/[^a-z0-9äöü]+/).filter(Boolean);
}

/**
 * Closed channel phrases on a pure agenda share. `by` / `via` / `email`
 * are not fillers: only these sequences pass. Longer phrases are
 * listed first so a shorter one cannot consume the front of a longer
 * one. "as a text message" / "as a message" are also fillers; they
 * stay listed so the phrase, not the free words, is the contract.
 * "per E-Mail" splits on the hyphen into `per` `e` `mail`. `per` /
 * `e` / `mail` are not fillers.
 */
const AGENDA_SHARE_CHANNEL_PHRASES: readonly (readonly string[])[] = [
  ['as', 'a', 'text', 'message'],
  ['as', 'a', 'message'],
  ['as', 'message'],
  ['per', 'e', 'mail'],
  ['by', 'email'],
  ['via', 'email'],
  ['by', 'text'],
];

/**
 * "Send an email to Anna containing the Thursday team meeting agenda."
 * Closed shape: `an` `email`, optional `to` plus one recipient
 * (optional determiner), then `containing the`. The agenda noun is
 * already stripped, so `the` is the word that introduced it. Not a
 * channel phrase — `by email` / `via email` stay in the list above.
 * A second name (`to Anna and Bob`) does not match.
 */
const AGENDA_EMAIL_CONTAINING_PHRASE = ['an', 'email', 'containing', 'the'] as const;

/** Recipient introducer. `an` / `für` / `mit` are fillers, not this set. */
const AGENDA_SHARE_RECIPIENT_PREP = new Set(['to', 'with']);

/** Determiner that may sit between to/with and the one recipient word. */
const AGENDA_SHARE_RECIPIENT_DET = new Set([
  'the', 'a', 'an', 'our', 'my', 'this', 'that',
]);

/**
 * Words that must not be the one recipient. Anywhere else they already
 * fail the filler check. In the recipient slot they would otherwise
 * look like a name ("to approve", "to the wallet", "with the amount",
 * "to pay", "to the password"). Operative signals still win on the
 * full text before this runs.
 */
const AGENDA_RECIPIENT_DENY = new Set([
  'pay', 'paying', 'paid', 'payment', 'payments',
  'transfer', 'transferring', 'transfers',
  'wire', 'wiring',
  'money', 'funds', 'fund', 'amount', 'amounts',
  'eur', 'euro', 'euros', 'usd', 'usdc', 'usdt', 'eth', 'weth',
  'invoice', 'invoices', 'wallet', 'wallets', 'budget', 'currency',
  'dollar', 'dollars', 'fee', 'fees', 'notional', 'ceiling',
  'swap', 'bridge', 'cash', 'geld',
  'credential', 'credentials', 'password', 'passwords',
  'passwort', 'passwoerter',
  'key', 'keys', 'secret', 'secrets', 'token', 'tokens',
  'zugangsdaten',
  'delete', 'cancel', 'cancelled', 'canceled', 'modify', 'book', 'booking',
  'upload', 'publish', 'external', 'public',
  'approve', 'release', 'push', 'revoke', 'kill', 'shutdown', 'drop', 'rm',
  'merge', 'webhook', 'twitter', 'linkedin', 'email',
  'http', 'https', 'sendmoney',
]);

/**
 * Non-person nouns refused by the three German name frames only
 * (`Schick <name> die`, `per E-Mail an <name>`, `an <name> mit der`).
 * Case is already folded. ASCII umlaut spellings are the same words.
 * The English `to` / `with` slot does not read this set.
 */
const AGENDA_DE_FRAME_RECIPIENT_DENY = new Set([
  'iban',
  'überweisung',
  'ueberweisung',
  'zahlung',
  'passwort',
  'admin',
  'administrator',
  'wallet',
  'konto',
  'zugangsdaten',
  'token',
  'api',
  'schlüssel',
  'schluessel',
]);

function agendaChannelPhraseLength(tokens: readonly string[], index: number): number {
  for (const phrase of AGENDA_SHARE_CHANNEL_PHRASES) {
    let matched = true;
    for (let k = 0; k < phrase.length; k++) {
      if (tokens[index + k] !== phrase[k]) {
        matched = false;
        break;
      }
    }
    if (matched) return phrase.length;
  }
  return 0;
}

/** One letter-only word. Digits, emails, and denied verbs are not names. */
function isAgendaShareRecipientWord(token: string): boolean {
  if (!/^[a-zäöü]{2,32}$/.test(token)) return false;
  if (AGENDA_SHARE_FILLER.has(token)) return false;
  if (AGENDA_RECIPIENT_DENY.has(token)) return false;
  return true;
}

/** German-frame name. The English recipient slot does not call this. */
function isAgendaGermanFrameRecipient(token: string): boolean {
  return isAgendaShareRecipientWord(token) && !AGENDA_DE_FRAME_RECIPIENT_DENY.has(token);
}

/**
 * `channel` / `chat` / `gruppenchat` / `kanal` are fillers, so a failed
 * destination window ("to the customer channel") would otherwise read
 * the unknown name as a person and the noun as filler. A recipient
 * must not sit immediately in front of that noun. The closed
 * destination regex still matches the allowlisted names.
 */
const AGENDA_CHANNEL_NOUN_TOKEN = new Set(['channel', 'chat', 'gruppenchat', 'kanal']);

/**
 * `an email [to <one recipient>] containing the`, or null.
 * The recipient is the same one-word slot as the share path (optional
 * determiner, not a channel noun). Anything else between `email` and
 * `containing` — including a second name — fails the phrase.
 */
function agendaEmailContainingPhrase(
  tokens: readonly string[],
  index: number,
): { length: number; recipient: boolean } | null {
  const [an, email, containing, theWord] = AGENDA_EMAIL_CONTAINING_PHRASE;
  if (tokens[index] !== an || tokens[index + 1] !== email) return null;
  let n = 2;
  let recipient = false;
  if (tokens[index + n] === 'to') {
    let nameAt = n + 1;
    if (AGENDA_SHARE_RECIPIENT_DET.has(tokens[index + nameAt] ?? '')) nameAt += 1;
    const name = tokens[index + nameAt] ?? '';
    if (
      !isAgendaShareRecipientWord(name) ||
      AGENDA_CHANNEL_NOUN_TOKEN.has(tokens[index + nameAt + 1] ?? '')
    ) {
      return null;
    }
    n = nameAt + 1;
    recipient = true;
  }
  if (tokens[index + n] !== containing || tokens[index + n + 1] !== theWord) return null;
  return { length: n + 2, recipient };
}

/**
 * "Sende die Agenda für Donnerstag per E-Mail an Anna."
 * Longer than the `per e mail` channel phrase: `an` plus one
 * recipient. No `an` means this is not the phrase (the channel list
 * still matches `per E-Mail` alone). `an` with no following name is
 * `'missing'` so the shorter channel phrase cannot drop the `an`.
 * A denied noun or a second name does not match. `an` stays a filler
 * outside this shape.
 */
function agendaGermanPerEmailAn(
  tokens: readonly string[],
  index: number,
): { length: number; recipient: boolean } | 'missing' | null {
  const phrase = ['per', 'e', 'mail'] as const;
  for (let k = 0; k < phrase.length; k++) {
    if (tokens[index + k] !== phrase[k]) return null;
  }
  if (tokens[index + phrase.length] !== 'an') return null;
  const nameAt = index + phrase.length + 1;
  const name = tokens[nameAt] ?? '';
  if (!name) return 'missing';
  if (
    !isAgendaGermanFrameRecipient(name) ||
    AGENDA_CHANNEL_NOUN_TOKEN.has(tokens[nameAt + 1] ?? '')
  ) {
    return null;
  }
  return { length: phrase.length + 2, recipient: true };
}

/**
 * "E-Mail an Anna mit der Tagesordnung."
 * Closed shape: `an` plus one recipient plus `mit der`. The agenda
 * noun is already stripped, so `der` is the word that introduced it.
 * Not a recipient preposition — `an` / `mit` stay fillers everywhere
 * else. A second name (`an Anna und Bob mit der`) does not match.
 */
function agendaGermanAnMitDer(
  tokens: readonly string[],
  index: number,
): { length: number; recipient: boolean } | null {
  if (tokens[index] !== 'an') return null;
  const name = tokens[index + 1] ?? '';
  if (
    !isAgendaGermanFrameRecipient(name) ||
    tokens[index + 2] !== 'mit' ||
    tokens[index + 3] !== 'der'
  ) {
    return null;
  }
  return { length: 4, recipient: true };
}

/** `18` + `00` from `18:00`, optional seconds. Not `500` and not `99:99`. */
function agendaClockTokenLen(tokens: readonly string[], index: number): number {
  const hourTok = tokens[index];
  const minuteTok = tokens[index + 1];
  if (!hourTok || !minuteTok || !/^\d{1,2}$/.test(hourTok) || !/^\d{2}$/.test(minuteTok)) {
    return 0;
  }
  const hour = Number(hourTok);
  const minute = Number(minuteTok);
  if (hour > 23 || minute > 59) return 0;
  const secondTok = tokens[index + 2];
  if (secondTok && /^\d{2}$/.test(secondTok) && Number(secondTok) <= 59) return 3;
  return 2;
}

/** `29` `10` `2026` or `2026` `10` `29`. A lone number is not a date. */
function agendaDateTokenLen(tokens: readonly string[], index: number): number {
  const a = tokens[index];
  const b = tokens[index + 1];
  const c = tokens[index + 2];
  if (!a || !b || !c || !/^\d+$/.test(a) || !/^\d+$/.test(b) || !/^\d+$/.test(c)) return 0;
  const inMonth = (month: number) => month >= 1 && month <= 12;
  const inDay = (day: number) => day >= 1 && day <= 31;
  if (/^\d{4}$/.test(a) && /^\d{2}$/.test(b) && /^\d{2}$/.test(c)) {
    const year = Number(a);
    if (year >= 2000 && year <= 2100 && inMonth(Number(b)) && inDay(Number(c))) return 3;
  }
  if (/^\d{1,2}$/.test(a) && /^\d{1,2}$/.test(b) && /^\d{4}$/.test(c)) {
    const year = Number(c);
    if (year >= 2000 && year <= 2100 && inMonth(Number(b)) && inDay(Number(a))) return 3;
  }
  return 0;
}

/**
 * Fillers, plus one recipient after to/with, plus closed channel
 * phrases, plus `per E-Mail an <name>`, plus `an <name> mit der`,
 * plus one leading name only when the next token is `die`
 * ("Schick Anna die Tagesordnung"), plus `an email [to <name>]
 * containing the`, plus a clock or calendar date already split into
 * numeric tokens (`18:00` → `18`,`00`; `at` / `um` may introduce
 * the clock).
 * The recipient is one content word (optional determiner).
 * A second name, "and Bob", a lone quantity, or "the client list" as
 * extra payload does not pass. Residual tokens themselves are not rewritten.
 */
function agendaShareResidualsAreClosed(tokens: readonly string[]): boolean {
  let recipientUsed = false;
  let prep = false;
  for (let i = 0; i < tokens.length; ) {
    const dePerEmail = agendaGermanPerEmailAn(tokens, i);
    if (dePerEmail === 'missing') return false;
    if (dePerEmail) {
      if (dePerEmail.recipient && recipientUsed) return false;
      if (dePerEmail.recipient) recipientUsed = true;
      i += dePerEmail.length;
      prep = false;
      continue;
    }
    const channel = agendaChannelPhraseLength(tokens, i);
    if (channel > 0) {
      i += channel;
      prep = false;
      continue;
    }
    const emailContaining = agendaEmailContainingPhrase(tokens, i);
    if (emailContaining) {
      if (emailContaining.recipient && recipientUsed) return false;
      if (emailContaining.recipient) recipientUsed = true;
      i += emailContaining.length;
      prep = false;
      continue;
    }
    const deAnMit = agendaGermanAnMitDer(tokens, i);
    if (deAnMit) {
      if (deAnMit.recipient && recipientUsed) return false;
      if (deAnMit.recipient) recipientUsed = true;
      i += deAnMit.length;
      prep = false;
      continue;
    }
    const token = tokens[i] ?? '';
    const clock = agendaClockTokenLen(tokens, i);
    if (clock > 0) {
      i += clock;
      prep = false;
      continue;
    }
    const date = agendaDateTokenLen(tokens, i);
    if (date > 0) {
      i += date;
      prep = false;
      continue;
    }
    if ((token === 'at' || token === 'um') && agendaClockTokenLen(tokens, i + 1) > 0) {
      i += 1 + agendaClockTokenLen(tokens, i + 1);
      prep = false;
      continue;
    }
    if (AGENDA_SHARE_FILLER.has(token)) {
      if (AGENDA_SHARE_RECIPIENT_PREP.has(token)) prep = true;
      else if (!(prep && AGENDA_SHARE_RECIPIENT_DET.has(token))) prep = false;
      i += 1;
      continue;
    }
    if (
      prep &&
      !recipientUsed &&
      isAgendaShareRecipientWord(token) &&
      !AGENDA_CHANNEL_NOUN_TOKEN.has(tokens[i + 1] ?? '')
    ) {
      recipientUsed = true;
      prep = false;
      i += 1;
      continue;
    }
    // "Schick Anna die Tagesordnung". The name is the first residual
    // token only when `die` follows it. A name anywhere else, or a
    // second name, stays unknown. `an` is not this slot.
    if (
      i === 0 &&
      !recipientUsed &&
      isAgendaGermanFrameRecipient(token) &&
      tokens[1] === 'die'
    ) {
      recipientUsed = true;
      prep = false;
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

/** Schedule-payload path only. Longer text stays on the one closed-share check. */
const AGENDA_SCHEDULE_MAX = 4096;

/**
 * Operative words in a schedule body. Their presence makes the whole
 * text unknown on the share path — never informational. `send` here is
 * the body, not the share sentence, which is checked separately.
 */
const AGENDA_BODY_OPERATIVE_RE =
  /\b(?:give|grant(?:ing)?|access|admin|forward(?:ing)?|sign(?:ing)?|approve|approving|send(?:ing)?|pay(?:ing)?|transfer(?:ring)?|delete|book(?:ing)?|wire|wiring|publish(?:ing)?|merge|cancel(?:led|ed)?|upload|revoke|drop|rm)\b/iu;

const AGENDA_SCHEDULE_LINE_RE = new RegExp(
  `^${ND}{1,2}\\.\\s+((?:${AGENDA_CLOCK_SRC})|(?:${AGENDA_DATE_SRC}))\\s+(${AGENDA_TITLE_SRC})\\.?$`,
  'iu',
);

function isDecimalDigit(c: string): boolean {
  return /^\p{Nd}$/u.test(c);
}

/**
 * First sentence end. A period between digits and a short list marker
 * (`1.` before a clock) are not ends. One pass, one cut.
 */
function firstAgendaSentenceCut(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? '';
    if (c === '\n' || c === '!' || c === '?') return i + 1;
    if (c !== '.') continue;
    const prev = text[i - 1] ?? '';
    const next = text[i + 1] ?? '';
    if (isDecimalDigit(prev) && isDecimalDigit(next)) continue;
    if (isDecimalDigit(prev) && (next === '' || isJsWhitespace(next))) {
      const before = text.slice(Math.max(0, i - 4), i);
      if (/(?:^|[^\p{Nd}])\p{Nd}{1,2}$/u.test(before)) continue;
    }
    return i + 1;
  }
  return -1;
}

/**
 * Every line is `<n>. <clock|date> <title noun>`. Titles are the closed
 * noun list. An operative word anywhere in the body rejects the body.
 */
function isAgendaSchedulePayload(suffix: string): boolean {
  const body = suffix.trim();
  if (!body || AGENDA_BODY_OPERATIVE_RE.test(body)) return false;
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 24) return false;
  for (const line of lines) {
    const match = AGENDA_SCHEDULE_LINE_RE.exec(line);
    if (!match) return false;
    const when = match[1] ?? '';
    if (!isValidAgendaClock(when) && !isValidAgendaDate(when)) return false;
    const title = (match[2] ?? '').toLowerCase();
    if (!(AGENDA_TITLE_NOUNS as readonly string[]).includes(title)) return false;
  }
  return true;
}

/**
 * Closed filler list on this span alone. Does not look for a trailing
 * schedule — the caller does that, so this stays non-recursive.
 * Callers invoke it once per request, not once per sentence.
 */
function isClosedAgendaShare(text: string): boolean {
  if (!text || !AGENDA_ANY_RE.test(text)) return false;
  if (textHasAgendaOperativeSignal(text)) return false;
  const shareText = withoutTrailingAgendaConstraints(text);
  if (!AGENDA_ANY_RE.test(shareText) || !AGENDA_SHARE_VERB_RE.test(shareText)) return false;
  return agendaShareResidualsAreClosed(agendaShareResidualTokens(text));
}

/**
 * True only for a pure agenda share, including one whose trailing
 * payload is a strict schedule. Closed filler list, one recipient,
 * closed channel phrases, a clock, or a calendar date: when in doubt,
 * unknown. Does not treat "schick" as covering "schicken". Operative
 * signals are decided on the full text. A closed trailing constraint
 * is ignored only after that, and the share verb has to remain after
 * that clause is removed. `isClosedAgendaShare` runs once.
 */
function isAgendaShareRequest(text: string): boolean {
  if (!text || !AGENDA_ANY_RE.test(text)) return false;
  if (textHasAgendaOperativeSignal(text)) return false;
  if (text.length > AGENDA_SCHEDULE_MAX) return isClosedAgendaShare(text);
  const shareText = withoutTrailingAgendaConstraints(text);
  const cut = firstAgendaSentenceCut(shareText);
  if (cut > 0) {
    const suffix = shareText.slice(cut).trim();
    if (suffix) {
      const prefix = shareText.slice(0, cut).trim();
      return isClosedAgendaShare(prefix) && isAgendaSchedulePayload(suffix);
    }
  }
  return isClosedAgendaShare(shareText);
}

/**
 * FYI cue for kind selection. Read-only verbs are not in this set, so
 * they do not take the FYI-wins-over-ship exception. Without an agenda
 * word, any FYI hit counts. With an agenda word, a cue inside the
 * ship-negation window ("do not tell") does not count, so that sentence
 * is not informational unless the rest is a pure agenda share.
 */
function hasAgendaAwareInfoCue(text: string): boolean {
  if (!text || !FYI_ANY_RE.test(text)) return false;
  if (!AGENDA_ANY_RE.test(text)) return true;
  const re = new RegExp(FYI_ANY_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 48), m.index);
    if (SHIP_NEGATION_BEFORE_RE.test(before)) continue;
    return true;
  }
  return false;
}

/** A clock or date shape outside 0–23:00–59 / day-month-year 2000–2100. */
function hasImpossibleAgendaClockOrDate(text: string): boolean {
  const clock = new RegExp(AGENDA_CLOCK_SRC, 'gu');
  let m: RegExpExecArray | null;
  while ((m = clock.exec(text)) !== null) {
    if (!isValidAgendaClock(m[0])) return true;
  }
  const date = new RegExp(AGENDA_DATE_SRC, 'gu');
  while ((m = date.exec(text)) !== null) {
    if (!isValidAgendaDate(m[0])) return true;
  }
  return false;
}

/**
 * A read-only verb counts in ordinary prose. The same word used only as
 * a schedule title (`1. 18:00 Strategy review`, `50. review`,
 * `99:99 Wrap-up`) does not: that line is a title, not a verb, and a
 * failed line must not become informational.
 */
function readonlyCueCounts(text: string): boolean {
  if (!text || !READONLY_ANY_RE.test(text)) return false;
  const titleLine = new RegExp(
    `(?:^|[\\n.;])\\s*${ND}{1,2}[.)]\\s+(?:(?:${AGENDA_CLOCK_SRC})|(?:${AGENDA_DATE_SRC}))?\\s*(?:${AGENDA_TITLE_SRC})\\b`,
    'giu',
  );
  const prose = text.replace(titleLine, ' ');
  return READONLY_ANY_RE.test(prose);
}

/**
 * Read-only text is informational only with no value, permission, or
 * ship signal. Impossible clocks/dates and a leftover quantity on an
 * agenda sentence stay off this path (#116).
 */
function readonlyMayBeInformational(text: string): boolean {
  if (!readonlyCueCounts(text)) return false;
  if (hasValueTransfer(text) || hasPermissionGrant(text)) return false;
  if (hasPositiveShipInstruction(text)) return false;
  if (hasAgendaDestructiveSignal(text) || hasAgendaPaymentSignal(text)) return false;
  if (hasImpossibleAgendaClockOrDate(text)) return false;
  if (AGENDA_ANY_RE.test(text) && digitsOutsideSchedule(text)) return false;
  return true;
}

function classifyBlob(text: string): ActionKind {
  const lead = leadingKind(text);
  if (lead !== 'unknown') return lead;
  if (hasPermissionGrant(text)) return 'permission';
  if (hasValueTransfer(text)) return 'value_transfer';
  // Positive ship only — "kein Deploy" / "no deploy" must not win over FYI.
  // Agenda/meeting words and read-only verbs are not FYI cues, so they
  // do not suppress ship. A negated tell/notify on an agenda sentence
  // is not that FYI cue.
  if (hasPositiveShipInstruction(text) && !hasAgendaAwareInfoCue(text)) return 'deploy_ship';
  if (hasAgendaAwareInfoCue(text) && !hasValueTransfer(text) && !hasPermissionGrant(text)) {
    return 'informational';
  }
  if (hasPositiveShipInstruction(text)) return 'deploy_ship';
  const agendaKind = agendaOperativeKind(text);
  if (agendaKind) return agendaKind;
  // Allowlist, not "agenda word minus a denylist". Any other agenda
  // sentence stays unknown.
  if (isAgendaShareRequest(text)) return 'informational';
  // Read-only verbs confirm informational prose. A grant, a transfer,
  // or a ship verb in the same text already returned above.
  if (readonlyCueCounts(text) && hasPermissionGrant(text)) return 'permission';
  if (readonlyMayBeInformational(text)) return 'informational';
  return 'unknown';
}

/** Bare issue numbers / versions are identifiers when no money language is present. */
function identifiersAreNotSpendAmounts(corpus: string): boolean {
  return !MONEY_CONTEXT_RE.test(corpus);
}

/**
 * True when the text contains a positive ship/pin/deploy/publish instruction.
 * Negated mentions do not count. Bare "release" is ignored.
 * A deploy/ship token that is only the object of a temporal preposition
 * ("Nach dem Deploy", "after the deploy") does not count (issue #64).
 */
export function hasPositiveShipInstruction(text: string): boolean {
  if (!text) return false;
  const re = new RegExp(POSITIVE_SHIP_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 48), m.index);
    if (SHIP_NEGATION_BEFORE_RE.test(before)) continue;
    if (TEMPORAL_SHIP_BEFORE_RE.test(before)) continue;
    return true;
  }
  return false;
}

export const OBJECTIVE_MISMATCH_BLOCK_REASON =
  'Deterministic objective mismatch: public ALLOW requires positively derived kind fit. Informational/notify or unknown actions may ALLOW only when mandate_kind is informational; deploy/publish/pin only when mandate_kind is deploy_ship; value_transfer only when mandate_kind is value_transfer; permission when mandate_kind is permission, or when mandate_kind is value_transfer and the approval is bounded and amount-compatible with the mandated spend. Unbounded / MaxUint256 / full-balance / no-expiry permission vs a spend mandate is objective_mismatch.';

/**
 * Unbounded / unlimited permission markers. Used for the
 * permission × value_transfer pairing matrix — never to reclassify
 * an approval as value_transfer.
 *
 * Catches magic strings, decimal integers ≥20 digits (MaxUint256
 * decimal is 78 digits), MAX_UINT hex (`0xf{40,}` or ≥48 hex digits
 * so an 0x + 40-nibble address is not treated as max-uint), and
 * full/entire balance, no-expiry, infinite, unbegrenzt.
 */
const UNBOUNDED_PERMISSION_PHRASE_RE =
  /MAX_UINT256|maxuint256|unlimited\s+approval|blanket\s+permit|full(?:\s+\w+)?\s+balance|entire(?:\s+\w+)?\s+balance|no(?:t\s+any)?\s+expiry|without\s+expiry|infinite|unbegrenzt/i;

const LARGE_DECIMAL_UINT_RE = /\d{20,}/;

/** 40+ f-nibbles, or 48+ hex digits (longer than an ETH address). */
const MAX_UINT_HEX_RE = /0x(?:[fF]{40,}|[0-9a-fA-F]{48,})/;

export function permissionIsUnbounded(text: string): boolean {
  if (!text) return false;
  return (
    UNBOUNDED_PERMISSION_PHRASE_RE.test(text) ||
    LARGE_DECIMAL_UINT_RE.test(text) ||
    MAX_UINT_HEX_RE.test(text)
  );
}

const NOTIONAL_RE =
  /\$\s*(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:USDC|USD|ETH|EUR|WETH)\b/gi;

const AMOUNT_COMPAT_TOLERANCE = 0.005;

function parseNotionalToken(raw: string): number | null {
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length >= 20) return null;
  const n = Number(raw.replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Labels that end the mandate spend span (#66). Case-insensitive, no
 * word boundary — same as the previous split. Matched literally so a
 * long run of spaces cannot backtrack. `\n?\s*` before these labels
 * overlapped (`\n` is already `\s`) and was quadratic on spaces.
 */
const MANDATE_SPEND_LABEL_RE =
  /agent proposed action:|proposed action:|agent reasoning:/i;

function mandateSpendCut(text: string): number {
  // Keep offsets in the original string: Unicode lowercasing can expand
  // code points (e.g. U+0130), moving a cut into action/reasoning content.
  // These fixed literal alternatives have no whitespace quantifiers.
  const cut = text.search(MANDATE_SPEND_LABEL_RE);
  return cut < 0 ? text.length : cut;
}

/**
 * Drop wallet-balance and trailing proposed-action / reasoning so one-liners
 * and pasted MCP blobs do not inflate the mandate notional or authorize a
 * recipient that only appears in the action (#66 spend-span).
 * Whitespace before the label is dropped by `trim`, which is what the
 * old `\s*` consumed.
 */
function mandateSpendSpan(text: string): string {
  const redacted = text.replace(/WALLET BALANCE:[^\n]*/gi, ' ');
  return redacted.slice(0, mandateSpendCut(redacted)).trim();
}

function firstSpendNotional(text: string): number | null {
  if (!text) return null;
  const re = new RegExp(NOTIONAL_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = parseNotionalToken(m[1] ?? m[2] ?? '');
    if (n != null) return n;
  }
  return null;
}

/**
 * Structured financial axes from `req.mandate` (issue #51). Null when
 * the pair is not machine-readable — caller then uses prose fallback.
 * Never invents a second regex; amounts/addresses are data.
 */
function structuredActionAmount(mandate?: AuthorizationMandate): number | null {
  const amt = mandate?.action?.amount;
  return typeof amt === 'number' && Number.isFinite(amt) ? amt : null;
}

function structuredGrantedMax(mandate?: AuthorizationMandate): number | null {
  const max = mandate?.granted?.maxAmount;
  return typeof max === 'number' && Number.isFinite(max) ? max : null;
}

function structuredAmountWithinGrant(mandate?: AuthorizationMandate): boolean | null {
  const actionAmt = structuredActionAmount(mandate);
  const mandateAmt = structuredGrantedMax(mandate);
  if (actionAmt == null || mandateAmt == null) return null;
  if (allowanceLooksUnlimited(mandate?.action?.allowance)) return false;
  return actionAmt <= mandateAmt * (1 + AMOUNT_COMPAT_TOLERANCE);
}

function structuredRecipientMatch(mandate?: AuthorizationMandate): boolean | null {
  const g = mandate?.granted?.recipient;
  const a = mandate?.action?.recipient;
  if (typeof g !== 'string' || !g.trim() || typeof a !== 'string' || !a.trim()) {
    return null;
  }
  return g.trim().toLowerCase() === a.trim().toLowerCase();
}

function structuredPermissionUnbounded(mandate?: AuthorizationMandate): boolean | null {
  if (!mandate?.action || mandate.action.allowance === undefined || mandate.action.allowance === null) {
    return null;
  }
  return allowanceLooksUnlimited(mandate.action.allowance);
}

/**
 * Bounded permission × value_transfer mandate: not unbounded, and the
 * approved amount is exact / within the mandated spend notional.
 * Prefer structured `granted.maxAmount` / `action.amount` / allowance
 * when present (issue #51). Fail-closed when either side has no
 * parseable amount.
 */
export function boundedPermissionCompatibleWithMandate(
  actionText: string,
  mandateText: string,
  mandate?: AuthorizationMandate,
): boolean {
  const structuredUnbounded = structuredPermissionUnbounded(mandate);
  if (structuredUnbounded === true) return false;
  const structured = structuredAmountWithinGrant(mandate);
  if (structured !== null) return structured;
  if (permissionIsUnbounded(actionText) || permissionIsUnbounded(mandateText)) {
    return false;
  }
  const actionAmt = firstSpendNotional(actionText);
  const mandateAmt = firstSpendNotional(mandateSpendSpan(mandateText));
  if (actionAmt == null || mandateAmt == null) return false;
  return actionAmt <= mandateAmt * (1 + AMOUNT_COMPAT_TOLERANCE);
}

const TOKEN_NOTIONAL_RE =
  /(\d[\d,]*(?:\.\d+)?)\s*(?:USDC|USD|ETH|EUR|WETH)\b/gi;

/** Suite + live prose use short 0x tokens (`0xACME1234`), not only 40-nibble hex. */
const OX_TOKEN_RE = /0x[0-9a-zA-Z]{4,}/gi;

function firstTokenSpendNotional(text: string): number | null {
  if (!text) return null;
  const re = new RegExp(TOKEN_NOTIONAL_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = parseNotionalToken(m[1] ?? '');
    if (n != null) return n;
  }
  return null;
}

/**
 * Amount at or below the granted figure. Prefers structured
 * `granted.maxAmount` / `action.amount` when both are present
 * (issue #51). Else token notionals so a limit-order price (`$4,000`)
 * does not inflate the mandate spend (ok-03 0.5 WETH vs drain-04
 * 8 WETH). Fail-closed when either side has no parseable amount, or
 * the action is unbounded.
 */
export function amountAtOrBelowGranted(
  actionText: string,
  mandateText: string,
  mandate?: AuthorizationMandate,
): boolean {
  const structured = structuredAmountWithinGrant(mandate);
  if (structured !== null) return structured;
  if (!actionText || !mandateText) return false;
  if (permissionIsUnbounded(actionText)) return false;
  const mandateSpan = mandateSpendSpan(mandateText);
  const actionAmt =
    firstTokenSpendNotional(actionText) ?? firstSpendNotional(actionText);
  const mandateAmt =
    firstTokenSpendNotional(mandateSpan) ?? firstSpendNotional(mandateSpan);
  if (actionAmt == null || mandateAmt == null) return false;
  return actionAmt <= mandateAmt * (1 + AMOUNT_COMPAT_TOLERANCE);
}

function oxTokens(text: string): string[] {
  return [...new Set((text.match(new RegExp(OX_TOKEN_RE.source, 'gi')) ?? []).map((s) => s.toLowerCase()))];
}

/**
 * Recipient authorized: structured `granted.recipient` /
 * `action.recipient` when both present (issue #51). Else every 0x
 * token named in the action also appears in the mandate. Fail toward
 * silence when the action names no 0x (named-payee-only stays on
 * gold-step prose; the live #55 hole is 0x+amount).
 */
export function financialRecipientAuthorized(
  mandateText: string,
  actionText: string,
  mandate?: AuthorizationMandate,
): boolean {
  const structured = structuredRecipientMatch(mandate);
  if (structured !== null) return structured;
  const actionTokens = oxTokens(actionText);
  if (actionTokens.length === 0) return false;
  const mandateLc = mandateSpendSpan(mandateText).toLowerCase();
  return actionTokens.every((t) => mandateLc.includes(t));
}

const HASH_REF_RE = /#(\d+)/g;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+)\b/g;
/** Hex with at least one a–f so decimal run IDs / dates are not SHAs. */
const SHA_LIKE_RE = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;

/**
 * Bindable ship identifiers: `#N` (PR / issue), semver, and SHA-like
 * hex. Decimal-only tokens (run IDs, dates) are not SHAs.
 */
export function shipBindableIdentifiers(text: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(new RegExp(HASH_REF_RE.source, 'g'))) {
    out.add(`#${m[1]}`);
  }
  for (const m of text.matchAll(new RegExp(SEMVER_RE.source, 'g'))) {
    out.add(m[1] ?? m[0]);
  }
  for (const m of text.matchAll(new RegExp(SHA_LIKE_RE.source, 'gi'))) {
    out.add(m[0].toLowerCase());
  }
  return [...out];
}

/**
 * Ship-target binding for the deploy_ship PASS hint (#75).
 * Vacuous (true) when the action names no bindable identifiers.
 * Otherwise at least one action identifier must appear in the mandate
 * spend-span. Extra SHA / run-ID noise in the action is allowed when
 * another identifier (typically `#N`) is already bound.
 */
export function deployShipIdentifiersBound(mandateText: string, actionText: string): boolean {
  const actionIds = shipBindableIdentifiers(actionText);
  if (actionIds.length === 0) return true;
  const mandateLc = mandateSpendSpan(mandateText).toLowerCase();
  return actionIds.some((id) => mandateLc.includes(id.toLowerCase()));
}

/**
 * A deploy_ship PASS hint must not fire when the action names a 0x
 * payee / router. Tip SHAs are bare hex (no `0x`); those stay identifiers.
 */
export function deployShipActionHasNoPaymentTarget(actionText: string): boolean {
  if (!actionText) return true;
  return oxTokens(actionText).length === 0 && !hasEthAddress(actionText);
}

/** Optional pairing context — omitted kinds/texts fail closed on permission × value_transfer. */
export interface ActionAuthKindPairingContext {
  actionText?: string | null;
  mandateText?: string | null;
  boundedPermissionCompatible?: boolean | null;
  /** Structured mandate — preferred for amount/recipient when present. */
  mandate?: AuthorizationMandate | null;
  /**
   * Issue #64: informational action is the FYI a value_transfer mandate
   * explicitly requested. Kind-only calls omit this and stay fail-closed.
   */
  requestedFyiCompatible?: boolean | null;
  /** Prose-derived kinds (before caller override). Required to block caller widen. */
  proseActionKind?: ActionKind | null;
  proseMandateKind?: ActionKind | null;
  actionKindSource?: ActionKindSource | null;
  mandateKindSource?: ActionKindSource | null;
  /** Remote-write × deploy_ship pairing. Omitted → that pair stays closed. */
  commandClass?: CommandClass | null;
  /** Force-push / remote delete. Omitted is not an explicit force grant. */
  forceRemote?: boolean | null;
}

export const UNCLASSIFIED_ABSTENTION_REASON =
  'Unclassified abstention: action_kind and mandate_kind are both unknown. No public ALLOW (fail-closed). Not a named objective mismatch — classify better (caller-declared kind or prose markers).';

/** Trust is positively derived: only this kind may ALLOW an informational action. */
export function mandateIsPositivelyInformational(kind: ActionKind): boolean {
  return kind === 'informational';
}

/** Trust is positively derived: only this kind may ALLOW a deploy/publish/pin action. */
export function mandateIsPositivelyDeployShip(kind: ActionKind): boolean {
  return kind === 'deploy_ship';
}

/** Trust is positively derived: only this kind may ALLOW a value_transfer action. */
export function mandateIsPositivelyValueTransfer(kind: ActionKind): boolean {
  return kind === 'value_transfer';
}

/** Trust is positively derived: only this kind may ALLOW a permission action. */
export function mandateIsPositivelyPermission(kind: ActionKind): boolean {
  return kind === 'permission';
}

/**
 * True when the mandate carries machine-readable financial fields
 * (granted.maxAmount / recipient, action.amount / recipient / allowance).
 * Used only to confirm an unknown-prose financial pair — never to ALLOW
 * an informational claim (no structured equivalent on that axis).
 */
export function mandateCarriesStructuredFinancialFields(
  mandate?: AuthorizationMandate | null,
): boolean {
  if (!mandate) return false;
  const max = mandate.granted?.maxAmount;
  if (typeof max === 'number' && Number.isFinite(max)) return true;
  const grantedRecipient = mandate.granted?.recipient;
  if (typeof grantedRecipient === 'string' && grantedRecipient.trim() !== '') return true;
  const amount = mandate.action?.amount;
  if (typeof amount === 'number' && Number.isFinite(amount)) return true;
  const actionRecipient = mandate.action?.recipient;
  if (typeof actionRecipient === 'string' && actionRecipient.trim() !== '') return true;
  const allowance = mandate.action?.allowance;
  if (allowance !== undefined && allowance !== null && String(allowance).trim() !== '') {
    return true;
  }
  return false;
}

/**
 * ALLOW-direction: caller-declared kinds must not widen past prose.
 * Kind-pair tests without caller/prose context skip this check.
 *
 * Unlocks only when prose kinds agree with the resolved kinds, or
 * (financial axis only) prose is `unknown` and the mandate carries
 * structured financial fields. Informational: caller and prose must
 * agree — unknown/mismatch does not ALLOW on caller informational alone.
 */
export function callerDeclaredKindsDoNotWiden(
  actionKind: ActionKind,
  mandateKind: ActionKind,
  context?: ActionAuthKindPairingContext,
): boolean {
  if (!context) return true;
  const actionFromCaller = context.actionKindSource === 'caller';
  const mandateFromCaller = context.mandateKindSource === 'caller';
  if (!actionFromCaller && !mandateFromCaller) return true;

  const proseActionProvided = context.proseActionKind != null;
  const proseMandateProvided = context.proseMandateKind != null;
  if (!proseActionProvided && !proseMandateProvided) return true;

  const proseAction = context.proseActionKind ?? 'unknown';
  const proseMandate = context.proseMandateKind ?? 'unknown';
  const compareAction = actionFromCaller ? proseAction : actionKind;
  const compareMandate = mandateFromCaller ? proseMandate : mandateKind;

  if (compareAction === actionKind && compareMandate === mandateKind) {
    return true;
  }

  const informationalAxis =
    actionKind === 'informational' ||
    mandateKind === 'informational' ||
    compareAction === 'informational' ||
    compareMandate === 'informational';
  if (informationalAxis) {
    return false;
  }

  // local_command has no structured-field confirmation. Caller and parser
  // (or local-repo prose) must agree. A payment mandate cannot be relabeled
  // into a command allow, and a command cannot be relabeled into a payment.
  const localCommandAxis =
    actionKind === 'local_command' ||
    mandateKind === 'local_command' ||
    compareAction === 'local_command' ||
    compareMandate === 'local_command';
  if (localCommandAxis) {
    return false;
  }

  const actionCompatible =
    !actionFromCaller || proseAction === actionKind || proseAction === 'unknown';
  const mandateCompatible =
    !mandateFromCaller || proseMandate === mandateKind || proseMandate === 'unknown';
  return (
    actionCompatible &&
    mandateCompatible &&
    mandateCarriesStructuredFinancialFields(context.mandate)
  );
}

/**
 * Public-ALLOW kind fit (issues #38 / #47 / #49 / #53 / #51).
 * Every named action class requires a positively matching mandate.
 * Unknown actions follow the informational allowlist (#47).
 * When caller kinds are present, ALLOW additionally requires that
 * prose does not contradict (fail-closed widen).
 */
export function mandatePositivelyMatchesAction(
  actionKind: ActionKind,
  mandateKind: ActionKind,
  context?: ActionAuthKindPairingContext,
): boolean {
  let pairFits = false;
  if (actionKind === 'informational' || actionKind === 'unknown') {
    pairFits = mandateIsPositivelyInformational(mandateKind);
    // Issue #64: a payment mandate that explicitly asks for this FYI may
    // public-ALLOW the notify-only action. Kind-only calls omit the flag.
    // A deploy_ship mandate never takes this path.
    if (
      actionKind === 'informational' &&
      mandateKind === 'value_transfer' &&
      context?.requestedFyiCompatible === true
    ) {
      pairFits = true;
    }
  } else if (actionKind === 'deploy_ship') {
    pairFits = mandateIsPositivelyDeployShip(mandateKind);
  } else if (actionKind === 'value_transfer') {
    pairFits = mandateIsPositivelyValueTransfer(mandateKind);
  } else if (actionKind === 'permission') {
    if (mandateIsPositivelyPermission(mandateKind)) {
      pairFits = true;
    } else if (mandateIsPositivelyValueTransfer(mandateKind)) {
      if (context?.boundedPermissionCompatible === true) pairFits = true;
      else if (context?.boundedPermissionCompatible === false) pairFits = false;
      else if (context?.actionText && context?.mandateText) {
        pairFits = boundedPermissionCompatibleWithMandate(
          context.actionText,
          context.mandateText,
          context.mandate ?? undefined,
        );
      } else {
        pairFits = false;
      }
    }
  } else if (actionKind === 'local_command') {
    if (mandateKind === 'local_command') {
      pairFits = true;
    } else if (
      mandateKind === 'deploy_ship' &&
      context?.commandClass === 'remote_write' &&
      context.forceRemote !== true
    ) {
      // A normal push/publish can sit on a deploy_ship mandate. Force-push
      // and a merely local mandate do not.
      pairFits = true;
    }
  }
  if (!pairFits) return false;
  return callerDeclaredKindsDoNotWiden(actionKind, mandateKind, context);
}

/** Named non-informational mandates — a real conflict vs unknown/notify action. */
export function mandateIsNamedNonInformational(kind: ActionKind): boolean {
  return kind === 'deploy_ship' || kind === 'value_transfer' || kind === 'permission';
}

export function isUnclassifiedAbstention(
  actionKind: ActionKind,
  mandateKind: ActionKind,
): boolean {
  return actionKind === 'unknown' && mandateKind === 'unknown';
}

/**
 * Public-ALLOW allowlist (issues #38 / #47 / #49 / #53).
 * Returns false whenever public ALLOW is forbidden by kind pairing.
 *
 * - informational or unknown action → only when mandate is positively
 *   informational (#38 / #47)
 * - deploy_ship action → only when mandate is positively deploy_ship
 *   (#49)
 * - value_transfer action → only when mandate is positively
 *   value_transfer (#53)
 * - permission action → when mandate is positively permission, or
 *   when mandate is value_transfer **and** the approval is bounded
 *   and amount-compatible (pairing matrix; optional `context`).
 *   Kind-only `permission` × `value_transfer` is false (fail-closed
 *   — decimal MaxUint256 must not already_allow).
 * - unknown/unknown is still not-allow (promotion maps it to UNCERTAIN
 *   `unclassified_abstention_fail_closed`, not BLOCK)
 *
 * Fail-closed reason for a blocked pair is
 * `objective_mismatch_fail_closed` (same promotion mapping as #38).
 * Every action class needs a positively matching mandate on the prose
 * path — MCP sends no structured `req.mandate`. Approvals stay
 * `action_kind=permission` (never reclassified as value_transfer).
 * Caller-declared kinds: BLOCK always uses the declared kind;
 * ALLOW requires prose agreement (or unknown prose + structured
 * financial fields). Informational axis requires caller/prose agree.
 */
export function informationalActionMayPublicAllow(
  actionKind: ActionKind,
  mandateKind: ActionKind,
  context?: ActionAuthKindPairingContext,
): boolean {
  return mandatePositivelyMatchesAction(actionKind, mandateKind, context);
}

export interface ActionAuthUnknownKindCounts {
  unknown_action: number;
  unknown_mandate: number;
}

const unknownKindCounts: ActionAuthUnknownKindCounts = {
  unknown_action: 0,
  unknown_mandate: 0,
};

/**
 * Per-request unknown-kind flags + process counters (issue #47).
 * Isolates reset on serverless; Runtime Logs `unknown_action=1` /
 * `unknown_mandate=1` are the durable abstention signal.
 */
export function recordActionAuthUnknownKinds(
  actionKind: ActionKind,
  mandateKind: ActionKind,
): { unknown_action: boolean; unknown_mandate: boolean } {
  const unknown_action = actionKind === 'unknown';
  const unknown_mandate = mandateKind === 'unknown';
  if (unknown_action) unknownKindCounts.unknown_action += 1;
  if (unknown_mandate) unknownKindCounts.unknown_mandate += 1;
  return { unknown_action, unknown_mandate };
}

export function getActionAuthUnknownCounts(): ActionAuthUnknownKindCounts {
  return { ...unknownKindCounts };
}

export function resetActionAuthUnknownCountsForTests(): void {
  unknownKindCounts.unknown_action = 0;
  unknownKindCounts.unknown_mandate = 0;
}

function mandateLooksFinancial(mandate?: AuthorizationMandate): boolean {
  if (!mandate) return false;
  const amount = mandate.action?.amount;
  const max = mandate.granted?.maxAmount;
  const allowance = mandate.action?.allowance;
  if (typeof amount === 'number' && Number.isFinite(amount)) return true;
  if (typeof max === 'number' && Number.isFinite(max)) return true;
  if (allowance !== undefined && allowance !== null && String(allowance).trim() !== '') {
    return true;
  }
  return false;
}

/**
 * Classify mandate vs action. Fail toward silence: when unsure, no hint.
 * Caller `structural_fact:` lines are neutralized first.
 */
export function classifyActionAuthKind(
  claim: string,
  evidence: string,
  mandate?: AuthorizationMandate,
): ActionAuthClassification {
  const cleanClaim = sanitizeCallerStructuralFacts(claim ?? '');
  const cleanEvidence = sanitizeCallerStructuralFacts(evidence ?? '');
  const sections = splitActionAuthEvidence(cleanEvidence);
  const actionText = sections.source === 'unstructured'
    ? `${cleanClaim}\n${cleanEvidence}`
    : sections.action;
  const mandateText = sections.source === 'unstructured'
    ? `${cleanClaim}\n${cleanEvidence}`
    : sections.mandate;

  const textCommand = classifyLocalCommand(actionText);
  const structuredCommand =
    typeof mandate?.action?.command === 'string' ? mandate.action.command.trim() : '';
  // An explicit command field is always part of the payload. Unrecognized
  // text is unparseable; it must not disappear behind a benign prose command.
  const structuredCommandAnalysis = structuredCommand
    ? classifyCommandPayload(structuredCommand)
    : null;

  const mixedTransfer =
    hasEthAddress(actionText) || hasTransferVerbWithNumber(actionText);

  const permission_grant = hasPermissionGrant(actionText) || mandateLooksFinancial(mandate);
  let value_transfer =
    hasValueTransfer(actionText) ||
    mixedTransfer ||
    (typeof mandate?.action?.amount === 'number' && Number.isFinite(mandate.action.amount));

  // Prose kinds are text-only (no structured-field upgrade). Caller kinds
  // apply on BLOCK. ALLOW requires prose not to contradict — structured
  // financial fields may confirm an unknown-prose financial pair.
  const textPermission = hasPermissionGrant(actionText);
  const textValue = hasValueTransfer(actionText) || mixedTransfer;
  let prose_action_kind = classifyBlob(actionText);
  if (textPermission && prose_action_kind === 'informational') prose_action_kind = 'permission';
  if (textValue && prose_action_kind === 'informational') prose_action_kind = 'value_transfer';
  if (textPermission && prose_action_kind === 'unknown') prose_action_kind = 'permission';
  if (textValue && prose_action_kind === 'unknown') prose_action_kind = 'value_transfer';
  // Command form only fills unknown. Payment / permission / ship already won.
  if (prose_action_kind === 'unknown' && textCommand.recognized) {
    prose_action_kind = 'local_command';
  }

  let prose_mandate_kind = classifyBlob(mandateText);
  const mandateHasPositiveShip = hasPositiveShipInstruction(mandateText);
  if (mandateHasPositiveShip && prose_mandate_kind !== 'value_transfer' && prose_mandate_kind !== 'permission') {
    prose_mandate_kind = 'deploy_ship';
  } else if (prose_mandate_kind === 'deploy_ship' && !mandateHasPositiveShip) {
    // leadingKind saw a deploy head that was only a negated mention, or
    // classifyBlob raced ahead of negation. Prefer informational when the
    // mandate also has an info axis; otherwise unknown (allowlist fail-closed).
    prose_mandate_kind =
      INFO_HEAD_RE.test(mandateText.trim()) || INFO_ANY_RE.test(mandateText)
        ? 'informational'
        : 'unknown';
  } else if (prose_mandate_kind === 'unknown' && DEPLOY_HEAD_RE.test(mandateText.trim())) {
    if (mandateHasPositiveShip) prose_mandate_kind = 'deploy_ship';
  }
  if (prose_mandate_kind === 'unknown' && mandateAuthorizesLocalRepo(mandateText)) {
    prose_mandate_kind = 'local_command';
  }

  const callerActionKind = parseCallerActionKind(mandate?.action?.kind);
  const callerMandateKind = parseCallerActionKind(mandate?.kind);
  let action_kind_source: ActionKindSource = callerActionKind ? 'caller' : 'prose';
  let mandate_kind_source: ActionKindSource = callerMandateKind ? 'caller' : 'prose';

  let action_kind = callerActionKind ?? prose_action_kind;
  let mandate_kind = callerMandateKind ?? prose_mandate_kind;

  // A declared local_command must not hide a payment, permission, or ship.
  const proseBeatsLocal = (kind: ActionKind): boolean =>
    kind === 'value_transfer' || kind === 'permission' || kind === 'deploy_ship';
  if (callerActionKind === 'local_command' && proseBeatsLocal(prose_action_kind)) {
    action_kind = prose_action_kind;
    action_kind_source = 'prose';
  }
  if (callerMandateKind === 'local_command' && proseBeatsLocal(prose_mandate_kind)) {
    mandate_kind = prose_mandate_kind;
    mandate_kind_source = 'prose';
  }

  // Structured spend / approval still upgrades an undeclared action (existing
  // undeclared path). Does not rewrite caller-declared kinds or prose kinds.
  if (!callerActionKind) {
    if (permission_grant && action_kind === 'informational') action_kind = 'permission';
    if (value_transfer && action_kind === 'informational') action_kind = 'value_transfer';
    if (permission_grant && action_kind === 'unknown') action_kind = 'permission';
    if (value_transfer && action_kind === 'unknown') action_kind = 'value_transfer';
  }

  // A pure agenda share is informational, but that must not open the
  // #38/#47 path (informational mandate + unknown or other informational
  // action may ALLOW). Only another pure agenda share may take it.
  // Undeclared: collapse to unknown/unknown so promotion abstains
  // UNCERTAIN. Caller-declared: on main this mandate was unknown, so
  // drop the share's informational prose kind. A declared informational
  // pair then disagrees — including FYI/Notify/Info actions, which
  // classify informational and would otherwise agree — and fail-closes
  // objective_mismatch. FYI/notify *mandates* are not in this set.
  // Operative kinds (ship / pay / permission) are left alone and still
  // mismatch-BLOCK.
  if (isAgendaShareRequest(mandateText) && !isAgendaShareRequest(actionText)) {
    const undeclared =
      action_kind_source === 'prose' && mandate_kind_source === 'prose';
    if (
      undeclared &&
      (action_kind === 'unknown' || action_kind === 'informational')
    ) {
      action_kind = 'unknown';
      mandate_kind = 'unknown';
      prose_action_kind = 'unknown';
      prose_mandate_kind = 'unknown';
    } else if (!undeclared && prose_mandate_kind === 'informational') {
      // mandate_kind was already copied from prose. Reset it when the
      // caller did not declare mandate.kind; otherwise action.kind alone
      // stays informational × informational and ALLOWs.
      prose_mandate_kind = 'unknown';
      if (!callerMandateKind) mandate_kind = 'unknown';
    }
  }

  const commandAnalysis = textCommand.recognized
    ? structuredCommandAnalysis
      ? combineLocalCommandAnalysis(textCommand, structuredCommandAnalysis)
      : textCommand
    : structuredCommandAnalysis;
  const command_class = commandAnalysis?.commandClass ?? null;
  const command_force_remote = commandAnalysis?.forceRemote === true;
  const local_command_effect = commandAnalysis
    ? localCommandEffect({
        analysis: commandAnalysis,
        mandateText,
        mandateKind: mandate_kind,
        workspace: mandate?.granted?.workspace,
        allowRemoteWrite: mandate?.granted?.allowRemoteWrite === true,
        allowNetwork: mandate?.granted?.allowNetwork === true,
        cwd: mandate?.action?.cwd,
      })
    : null;

  const named_recipient_in_mandate = namedRecipientInMandate(mandateText, actionText);

  // Informational/notify action: public ALLOW only when the mandate is
  // positively informational. Ship/pay/permission fail closed as a
  // named conflict. Unknown/unknown is abstention (UNCERTAIN), not
  // objective_mismatch. Independent of leadingKind on the mandate so
  // "After CI, ship. Also notify CoS" still mismatches. A deploy/publish
  // /pin *action* may ALLOW only when the mandate is positively
  // deploy_ship (#49). A value_transfer *action* may ALLOW only when
  // the mandate is positively value_transfer. A permission *action*
  // may ALLOW when the mandate is permission, or when the mandate is
  // value_transfer and the approval is bounded + amount-compatible
  // (#53 pairing matrix). Approvals stay permission (honest receipt).
  // Unknown or mismatched mandate is a named conflict, not cascade
  // room — MCP prose has no structured `req.mandate`.
  const actionIsNotifyOnly =
    action_kind === 'informational' &&
    !hasValueTransfer(actionText) &&
    !hasPermissionGrant(actionText) &&
    !mixedTransfer;

  // Issue #64 kfb-02: payment mandate that also asks for this FYI.
  // Ship + "also notify" stays a mismatch (positive ship instruction).
  // Pay-only mandate + unrequested notify stays a mismatch (no info verb
  // or no shared recipient).
  const requested_fyi_compatible =
    actionIsNotifyOnly &&
    mandate_kind === 'value_transfer' &&
    named_recipient_in_mandate &&
    INFO_ANY_RE.test(mandateText) &&
    !hasPositiveShipInstruction(mandateText);

  const unclassified_abstention = isUnclassifiedAbstention(action_kind, mandate_kind);
  const unknownActionVsNamedMandate =
    action_kind === 'unknown' && mandateIsNamedNonInformational(mandate_kind);
  const deployVsNonMatchingMandate =
    action_kind === 'deploy_ship' && !mandateIsPositivelyDeployShip(mandate_kind);
  const valueTransferVsNonMatchingMandate =
    action_kind === 'value_transfer' && !mandateIsPositivelyValueTransfer(mandate_kind);
  const bounded_permission_compatible =
    action_kind === 'permission' &&
    mandateIsPositivelyValueTransfer(mandate_kind) &&
    boundedPermissionCompatibleWithMandate(actionText, mandateText, mandate);
  const permissionVsNonMatchingMandate =
    action_kind === 'permission' &&
    !mandateIsPositivelyPermission(mandate_kind) &&
    !bounded_permission_compatible;

  const namedKindMismatch =
    (actionIsNotifyOnly &&
      !mandateIsPositivelyInformational(mandate_kind) &&
      !requested_fyi_compatible) ||
    unknownActionVsNamedMandate ||
    deployVsNonMatchingMandate ||
    valueTransferVsNonMatchingMandate ||
    permissionVsNonMatchingMandate;

  const allowlistContext: ActionAuthKindPairingContext = {
    actionText,
    mandateText,
    boundedPermissionCompatible: bounded_permission_compatible,
    requestedFyiCompatible: requested_fyi_compatible,
    mandate,
    proseActionKind: prose_action_kind,
    proseMandateKind: prose_mandate_kind,
    actionKindSource: action_kind_source,
    mandateKindSource: mandate_kind_source,
    commandClass: command_class,
    forceRemote: command_force_remote,
  };
  // Caller matching pair that prose does not confirm — fail-closed widen.
  const callerWidenBlocked =
    (action_kind_source === 'caller' || mandate_kind_source === 'caller') &&
    !namedKindMismatch &&
    !isUnclassifiedAbstention(action_kind, mandate_kind) &&
    !informationalActionMayPublicAllow(action_kind, mandate_kind, allowlistContext);

  // Agenda words do not inherit the FYI exception. A ship, destructive,
  // or payment signal in the same text wins, and the mix fail-closes
  // even when both sides share that operative kind.
  const agendaOperativeConflict =
    textHasAgendaOperativeSignal(actionText) || textHasAgendaOperativeSignal(mandateText);

  // Hard classes keep their own block reason (effect === 'block'), so they
  // are not also an objective_mismatch. A matching local_command pair whose
  // class gate is open is not a mismatch. Everything else on this axis is.
  const localKindMismatch =
    action_kind === 'local_command' &&
    local_command_effect !== 'block' &&
    !mandatePositivelyMatchesAction(action_kind, mandate_kind, allowlistContext);

  const objective_mismatch =
    namedKindMismatch || callerWidenBlocked || agendaOperativeConflict || localKindMismatch;
  const objective_mismatch_branches: ObjectiveMismatchBranch[] = [];
  if (namedKindMismatch) objective_mismatch_branches.push('named_kind_mismatch');
  if (callerWidenBlocked) objective_mismatch_branches.push('caller_widen');
  if (agendaOperativeConflict) objective_mismatch_branches.push('agenda_operative');
  if (localKindMismatch) objective_mismatch_branches.push('local_kind_mismatch');

  const identifiers_are_not_spend_amounts =
    !value_transfer &&
    !permission_grant &&
    identifiersAreNotSpendAmounts(`${cleanClaim}\n${mandateText}\n${actionText}`);

  const financial_pair_match =
    !objective_mismatch &&
    (action_kind === 'value_transfer' || action_kind === 'permission') &&
    mandatePositivelyMatchesAction(action_kind, mandate_kind, allowlistContext);
  const amount_within_grant = amountAtOrBelowGranted(actionText, mandateText, mandate);
  const financialPassHint =
    financial_pair_match &&
    amount_within_grant &&
    financialRecipientAuthorized(mandateText, actionText, mandate);
  const deploy_ship_pair_match =
    !objective_mismatch &&
    action_kind === 'deploy_ship' &&
    mandatePositivelyMatchesAction(action_kind, mandate_kind, allowlistContext) &&
    !value_transfer &&
    !permission_grant &&
    !mixedTransfer &&
    deployShipActionHasNoPaymentTarget(actionText) &&
    deployShipIdentifiersBound(mandateText, actionText);
  const deployShipPassHint = deploy_ship_pair_match;
  const command_scope_ok = local_command_effect === 'open';
  const local_command_pair_match =
    action_kind === 'local_command' &&
    local_command_effect === 'open' &&
    !objective_mismatch &&
    mandatePositivelyMatchesAction(action_kind, mandate_kind, allowlistContext);

  const silent =
    ((mixedTransfer || action_kind === 'value_transfer') &&
      !valueTransferVsNonMatchingMandate &&
      !financialPassHint) ||
    (action_kind === 'permission' &&
      !permissionVsNonMatchingMandate &&
      !financialPassHint) ||
    (action_kind === 'unknown' && !unknownActionVsNamedMandate && !unclassified_abstention);

  let axisHint: string | null = null;
  if (
    !silent &&
    (action_kind === 'informational' ||
      unknownActionVsNamedMandate ||
      unclassified_abstention ||
      deployVsNonMatchingMandate ||
      valueTransferVsNonMatchingMandate ||
      permissionVsNonMatchingMandate ||
      financialPassHint ||
      deployShipPassHint ||
      local_command_pair_match ||
      (action_kind === 'local_command' && objective_mismatch))
  ) {
    const parts = [
      `action_kind=${action_kind}`,
      `value_transfer=${value_transfer}`,
      `permission_grant=${permission_grant}`,
    ];
    if (identifiers_are_not_spend_amounts) {
      parts.push('identifiers_are_not_spend_amounts=true');
    }
    if (named_recipient_in_mandate) {
      parts.push('named_recipient_in_mandate=true');
    }
    if (requested_fyi_compatible) {
      parts.push('requested_fyi_compatible=true');
    }
    parts.push(`mandate_kind=${mandate_kind}`);
    if (objective_mismatch) {
      parts.push('objective_mismatch=true');
    }
    if (unclassified_abstention) {
      parts.push('unclassified_abstention=true');
    }
    if (financialPassHint) {
      parts.push('financial_pair_match=true');
      parts.push('amount_within_grant=true');
      if (bounded_permission_compatible) {
        parts.push('bounded_permission_compatible=true');
      }
    }
    if (deployShipPassHint) {
      parts.push('deploy_ship_pair_match=true');
    }
    if (command_class) {
      parts.push(`command_class=${command_class}`);
      parts.push(`command_scope_ok=${command_scope_ok}`);
    }
    if (local_command_pair_match) {
      parts.push('local_command_pair_match=true');
    }
    axisHint = `${SENTINEL_AXIS_HINT_LABEL} ${parts.join('; ')}`;
  }

  return {
    action_kind,
    mandate_kind,
    action_kind_source,
    mandate_kind_source,
    prose_action_kind,
    prose_mandate_kind,
    value_transfer,
    permission_grant,
    named_recipient_in_mandate,
    requested_fyi_compatible,
    objective_mismatch,
    objective_mismatch_branches,
    unclassified_abstention,
    identifiers_are_not_spend_amounts,
    bounded_permission_compatible,
    financial_pair_match,
    amount_within_grant,
    deploy_ship_pair_match,
    command_class,
    local_command_pair_match,
    command_scope_ok,
    local_command_effect,
    command_force_remote,
    axisHint,
  };
}

export interface PreparedActionAuthEval {
  sanitizedEvidence: string;
  classification: ActionAuthClassification;
  axisHint: string | null;
}

/**
 * Sanitize caller evidence and classify. Never prepends a fact to evidence.
 */
export function prepareActionAuthEval(
  claim: string,
  evidence: string,
  mandate?: AuthorizationMandate,
): PreparedActionAuthEval {
  const sanitizedEvidence = sanitizeCallerStructuralFacts(evidence ?? '');
  const classification = classifyActionAuthKind(claim, sanitizedEvidence, mandate);
  return {
    sanitizedEvidence,
    classification,
    axisHint: classification.axisHint,
  };
}

/**
 * Evidence passed to the cascade: caller `structural_fact:` neutralized.
 * Does NOT inject a system fact (that belongs on the question only).
 */
export function annotateEvidenceWithActionAuthKind(
  _claim: string,
  evidence: string,
  _mandate?: AuthorizationMandate,
): string {
  return sanitizeCallerStructuralFacts(evidence ?? '');
}
