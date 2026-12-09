import type { VercelRequest, VercelResponse } from '@vercel/node';
import { validateVerifyRequest } from '../../src/validation.js';
import { verify } from '../../src/engine/index.js';
import {
  isPotCliIntegrityError,
  potCliIntegrity,
  potCliIntegrityUnavailablePayload,
} from '../../src/engine/pot-cli-integrity.js';
import { buildAttestationData, issueAttestation } from '../../src/eas/attest.js';
import { buildBillingEvent, recordBillingEvent } from '../../src/billing.js';
import {
  validateApiKey,
  checkRateLimit,
  checkGlobalRateLimit,
  rateLimitUnavailablePayload,
  AUTHENTICATED_RATE_LIMIT_PER_MINUTE,
  RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_S,
} from '../../src/auth.js';
import { x402Gate } from '../../src/middleware/x402.js';
import { processSignedEvidence, applyEvidenceEffects } from '../../src/evidence-processing.js';
import type { PaymentPlatform } from '../../src/types.js';
import { runShadowObservability } from '../../src/adr0020/shadow.js';
import {
  isModelConfigError,
  isModelConfigReady,
  modelConfigUnavailablePayload,
} from '../../src/model-config.js';
import { maybeIssueSignedExport, maybeIssueSignedExportV2 } from '../../src/canonical-export.js';
import type { SignedCanonicalExport } from '../../src/canonical-export.js';
import {
  canonicalBindsRequest,
  computeRequestHash,
} from '../../src/request-binding.js';
import {
  prepareV2CommitmentSupplements,
  responseDigestSalt,
} from '../../src/package-digest.js';
import { getPotCliVersion, publishablePotCliVersion } from '../../src/runtime-versions.js';
import {
  bodyWithoutMandateProof,
  evaluateMandateRequestPath,
  mandateProofEnforceEnabled,
  mandateRequestDeps,
  verdictAfterVerifiedMandate,
  type MandateVerifiedContinuation,
} from '../../src/mandate-request-path.js';

const VERSION = '0.1.0';
const VALID_PLATFORMS: PaymentPlatform[] = ['openserv', 'acp', 'direct'];
const MAX_BODY_SIZE = 1_000_000; // 1MB
/** Preview-only HEAD probe: sha256 of the resolved pot-cli evaluator file. */
const EVALUATOR_SHA256_HEADER = 'X-Sentinel-Evaluator-Sha256';

/**
 * Publish a signed export only when its canonical carries this server hash.
 * A missing or different requestHash is not sent. Never throws.
 */
function publishBoundExport(
  exp: SignedCanonicalExport | null,
  requestHash: string,
): SignedCanonicalExport | undefined {
  if (!exp) return undefined;
  try {
    if (!canonicalBindsRequest(exp.canonical, requestHash)) return undefined;
    return exp;
  } catch {
    return undefined;
  }
}

/** Public semver for meta.pot_cli. Lookup failures omit the field and do not change the verdict. */
function readPublishablePotCli(): string | undefined {
  try {
    return publishablePotCliVersion(getPotCliVersion());
  } catch {
    return undefined;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  try {
    // --- Standard Headers ---
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Sentinel-Key, X-Sentinel-Platform, X-Sentinel-Agent-Id, X-Sentinel-Attest, X-Sentinel-Attest-Recipient');
    res.setHeader('X-Sentinel-Version', VERSION);
    res.setHeader('X-Request-Id', requestId);

    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    // --- Preview-only evaluator integrity probe (tier1-citation-fix, refs #143). ---
    // HEAD on a Vercel Preview runs the integrity guard inside this function
    // bundle and returns before auth, rate limit, Redis, x402/billing and any
    // model or cascade code. 204 carries the sha256 of the evaluator file the
    // bundle resolves; 503 when the check fails. Elsewhere HEAD stays a 405.
    if (req.method === 'HEAD' && process.env.VERCEL_ENV === 'preview') {
      res.setHeader('Cache-Control', 'no-store');
      const integrity = potCliIntegrity();
      if (integrity.ok && integrity.sha256) {
        res.setHeader(EVALUATOR_SHA256_HEADER, integrity.sha256);
        return res.status(204).end();
      }
      res.setHeader('X-Sentinel-Error-Code', 'EVALUATOR_INTEGRITY_UNAVAILABLE');
      return res.status(503).json(potCliIntegrityUnavailablePayload(requestId));
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED', allowed: ['POST'] });
    }

    // --- Content-Type + Body Size ---
    const contentType = req.headers['content-type'];
    if (contentType && !contentType.includes('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json', code: 'UNSUPPORTED_MEDIA_TYPE' });
    }

    if (req.body && JSON.stringify(req.body).length > MAX_BODY_SIZE) {
      return res.status(413).json({ error: 'Request too large', code: 'PAYLOAD_TOO_LARGE', max_bytes: MAX_BODY_SIZE });
    }

    // --- Auth (Phase 0: open, Phase 1: X-Sentinel-Key) ---
    const authResult = validateApiKey(req.headers['x-sentinel-key'] as string | undefined);
    if (!authResult.valid) {
      return res.status(401).json({ error: authResult.error, code: 'UNAUTHORIZED' });
    }

    // --- Model config (SERV_API_KEY). Fail before x402 so a down gate is not billed. ---
    // 503 MODEL_CONFIG_MISSING = gate-down, not cascade UNCERTAIN / 500 INTERNAL_ERROR.
    if (!isModelConfigReady()) {
      return res.status(503).json(modelConfigUnavailablePayload(requestId));
    }

    // --- Evaluator integrity (loaded pot-cli build carries the vendored patches). ---
    // Same gate-down class: 503 before x402 and before any model call. Without
    // the patch a model step could skip the citation check (tier1-citation-fix).
    if (!potCliIntegrity().ok) {
      return res.status(503).json(potCliIntegrityUnavailablePayload(requestId));
    }

    // --- Rate Limiting BEFORE x402 (ADR-0021). ---
    // Unset Redis → in-memory fallback. Configured-but-broken Redis → 503
    // RATE_LIMIT_UNAVAILABLE (fail closed; do not bill / settle).
    const rateLimitKey =
      (req.headers['x-sentinel-key'] as string) ??
      (req.headers['x-forwarded-for'] as string) ??
      'anonymous';
    const rateLimit =
      authResult.valid && req.headers['x-sentinel-key']
        ? await checkRateLimit(rateLimitKey, AUTHENTICATED_RATE_LIMIT_PER_MINUTE)
        : await checkGlobalRateLimit();

    if (rateLimit.unavailable) {
      res.setHeader('Retry-After', String(RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_S));
      return res.status(503).json(rateLimitUnavailablePayload(requestId));
    }

    res.setHeader('X-RateLimit-Remaining', rateLimit.remaining.toString());

    if (!rateLimit.allowed) {
      const retryAfterMs =
        typeof rateLimit.resetAt === 'number'
          ? Math.max(rateLimit.resetAt - Date.now(), 0)
          : 60_000;
      res.setHeader('Retry-After', Math.max(1, Math.ceil(retryAfterMs / 1000)).toString());
      return res.status(429).json({
        error: 'Rate limit exceeded',
        code: 'RATE_LIMITED',
        remaining: 0,
        retry_after_ms: retryAfterMs,
      });
    }

    // Request binding (ADR-0024). Hash the parsed body before payment,
    // validation rewriting, or the engine. Lone surrogates and any other
    // preimage failure are an error: no engine call, no signed export, no ALLOW.
    // The hash is not read from a client field. Headers are not covered.
    let requestHash: string;
    try {
      requestHash = computeRequestHash(req.body);
    } catch {
      console.error(`[sentinel/verify:${requestId}] request binding rejected`);
      return res.status(400).json({
        error: 'Validation failed',
        code: 'INVALID_REQUEST',
        details: [{ field: 'body', message: 'Request body is not well-formed Unicode' }],
      });
    }

    // ADR-0023 stage 4. Default off: this block is inactive and the rest of
    // the handler is unchanged. A verified proof is a precondition only.
    let mandateVerified: MandateVerifiedContinuation | undefined;
    if (mandateProofEnforceEnabled()) {
      const mandateDecision = await evaluateMandateRequestPath({
        authRequired: process.env.SENTINEL_AUTH_REQUIRED === 'true',
        apiKey: typeof req.headers['x-sentinel-key'] === 'string' ? req.headers['x-sentinel-key'] : '',
        accountIdFromAuth: authResult.accountId,
        agentIdHeader: req.headers['x-sentinel-agent-id'],
        body: req.body,
        requestId,
        deps: mandateRequestDeps(req),
      });
      if (mandateDecision.action === 'unavailable') {
        return res.status(503).json(mandateDecision.body);
      }
      if (mandateDecision.action === 'unauthorized') {
        return res.status(401).json({ error: 'Invalid API key', code: 'UNAUTHORIZED' });
      }
      if (mandateDecision.action === 'block') {
        return res.status(200).json(mandateDecision.body);
      }
      mandateVerified = mandateDecision.verified;
    }

    // --- x402 Payment Gate (after auth + rate limit, before engine) ---
    const paymentResult = await x402Gate(req, res);
    if (!paymentResult.allowed) {
      return; // Gate already sent the 402/4xx response
    }

    // --- Request Validation ---
    // Flag off passes the original body. Flag on drops mandate_proof so the
    // legacy whitelist does not 400 a field the gate already handled.
    const result = validateVerifyRequest(
      mandateProofEnforceEnabled() ? bodyWithoutMandateProof(req.body) : req.body,
    );
    if (!result.valid) {
      return res.status(400).json({
        error: 'Validation failed',
        code: 'INVALID_REQUEST',
        details: (result as { valid: false; errors: unknown[] }).errors,
      });
    }

    // --- Platform Detection ---
    const rawPlatform = req.headers['x-sentinel-platform'] as string | undefined;
    const platform: PaymentPlatform = (rawPlatform && VALID_PLATFORMS.includes(rawPlatform as PaymentPlatform))
      ? rawPlatform as PaymentPlatform
      : authResult.platform ?? 'direct';
    const agentId = (req.headers['x-sentinel-agent-id'] as string | undefined) ?? authResult.agent_id;

    // --- Engine call — pure verification ---
    // One request object for the engine and for F1. A verified proof
    // replaces the mandate with the strict normalized object, including
    // fields the legacy normalizer drops (for example action.content).
    // Flag off keeps the validated request reference unchanged.
    const requestToVerify = mandateVerified
      ? { ...result.data, mandate: mandateVerified.normalizedMandate }
      : result.data;
    const response = await verify(requestToVerify);

    // --- Evidence Processing (F1) ---
    const evidenceResult = processSignedEvidence(requestToVerify);
    let processedResponse = applyEvidenceEffects(response, evidenceResult, requestToVerify);
    if (mandateVerified) {
      const nextVerdict = verdictAfterVerifiedMandate(processedResponse.verdict, mandateVerified);
      if (nextVerdict !== processedResponse.verdict) {
        processedResponse = { ...processedResponse, verdict: nextVerdict };
      }
    }

    // --- Response Validation ---
    if (!processedResponse.verdict || !['ALLOW', 'BLOCK', 'UNCERTAIN'].includes(processedResponse.verdict)) {
      console.error(`[sentinel/verify:${requestId}] invalid processed response: verdict=${processedResponse.verdict}`);
      return res.status(502).json({ error: 'Engine returned invalid response', code: 'ENGINE_ERROR' });
    }

    // --- EAS attestation (opt-in via X-Sentinel-Attest header) ---
    const attestationData = buildAttestationData(result.data, processedResponse);
    const wantsAttestation = req.headers['x-sentinel-attest'] === 'true';
    const attestationEnabled = !!process.env.ATTESTER_PRIVATE_KEY;
    let attestationResult: { uid: string; txHash: string } | null = null;

    if (wantsAttestation && attestationEnabled && processedResponse.verdict === 'ALLOW') {
      try {
        const recipient = (req.headers['x-sentinel-attest-recipient'] as string) ?? undefined;
        const result = await issueAttestation(attestationData, { recipient });
        attestationResult = { uid: result.uid, txHash: result.txHash };
        console.log(`[sentinel/verify:${requestId}] attestation issued: uid=${result.uid} tx=${result.txHash}`);
      } catch (attestError) {
        // Attestation failure should NOT block the verification response
        console.error(`[sentinel/verify:${requestId}] attestation failed:`, attestError instanceof Error ? attestError.message : attestError);
      }
    }

    // --- Billing event (logged + Stripe meter if configured) ---
    const billingEvent = buildBillingEvent(processedResponse, { platform, agent_id: agentId });
    await recordBillingEvent(billingEvent);

    const promotionReason = processedResponse.meta.promotion?.reason;
    const mandateKind = processedResponse.meta.promotion?.mandate_kind;
    const actionKind = processedResponse.meta.promotion?.action_kind;
    const mandateKindSource = processedResponse.meta.promotion?.mandate_kind_source;
    const actionKindSource = processedResponse.meta.promotion?.action_kind_source;
    const unknownAction = processedResponse.meta.promotion?.unknown_action;
    const unknownMandate = processedResponse.meta.promotion?.unknown_mandate;
    const unclassifiedAbstention = processedResponse.meta.promotion?.unclassified_abstention;
    // Issue #85: Add prose kinds and caller diagnostics to logging
    const proseActionKind = processedResponse.meta.promotion?.prose_action_kind;
    const proseMandateKind = processedResponse.meta.promotion?.prose_mandate_kind;
    const callerKindsDiagnostic = processedResponse.meta.promotion?.caller_kinds_diagnostic;
    console.log(
      `[sentinel/verify:${requestId}] verdict=${processedResponse.verdict} confidence=${processedResponse.confidence} tier=${processedResponse.tier} mode=${processedResponse.mode} duration=${processedResponse.meta.duration_ms}ms platform=${platform} agent=${agentId ?? 'none'}` +
        `${processedResponse.meta.evidence_verification ? ` evidence=${processedResponse.meta.evidence_verification.length}` : ''}` +
        `${processedResponse.meta.proof_strength ? ` proof=${processedResponse.meta.proof_strength}` : ''}` +
        `${promotionReason ? ` promotion=${promotionReason}` : ''}` +
        `${mandateKind ? ` mandate_kind=${mandateKind}` : ''}` +
        `${actionKind ? ` action_kind=${actionKind}` : ''}` +
        `${mandateKindSource ? ` mandate_kind_source=${mandateKindSource}` : ''}` +
        `${actionKindSource ? ` action_kind_source=${actionKindSource}` : ''}` +
        `${proseActionKind ? ` prose_action_kind=${proseActionKind}` : ''}` +
        `${proseMandateKind ? ` prose_mandate_kind=${proseMandateKind}` : ''}` +
        `${callerKindsDiagnostic?.caller_action_kind ? ` caller_action_kind=${callerKindsDiagnostic.caller_action_kind}` : ''}` +
        `${callerKindsDiagnostic?.caller_mandate_kind ? ` caller_mandate_kind=${callerKindsDiagnostic.caller_mandate_kind}` : ''}` +
        `${callerKindsDiagnostic?.caller_kinds_do_not_widen !== undefined ? ` caller_kinds_do_not_widen=${callerKindsDiagnostic.caller_kinds_do_not_widen ? 1 : 0}` : ''}` +
        `${callerKindsDiagnostic?.triggering_rule ? ` triggering_rule=${callerKindsDiagnostic.triggering_rule}` : ''}` +
        `${unknownAction !== undefined ? ` unknown_action=${unknownAction ? 1 : 0}` : ''}` +
        `${unknownMandate !== undefined ? ` unknown_mandate=${unknownMandate ? 1 : 0}` : ''}` +
        `${unclassifiedAbstention !== undefined ? ` unclassified_abstention=${unclassifiedAbstention ? 1 : 0}` : ''}`,
    );

    // --- M1 signed canonical export (only when SENTINEL_EXPORT_PRIVATE_KEY set) ---
    // Both canonicals carry the same server-computed requestHash (ADR-0024).
    // An export that does not bind this request is omitted. Omitted when the
    // signer is unset so the pre-M1 response shape stays compatible.
    // A v2 failure omits signed_export_v2 only — never the verdict or v1.
    const exportNowSeconds = Math.floor(Date.now() / 1000);
    const signedExport = publishBoundExport(
      maybeIssueSignedExport(processedResponse, process.env, exportNowSeconds, {}, { requestHash }),
      requestHash,
    );
    // Salted v2 commitments. A failure omits the digests and the salt.
    // It does not change the verdict, the promotion, or signed_export (v1).
    const commitment = prepareV2CommitmentSupplements(
      mandateVerified ? mandateVerified.normalizedMandate : result.data.mandate,
    );
    const signedExportV2 = publishBoundExport(
      maybeIssueSignedExportV2(
        processedResponse,
        process.env,
        exportNowSeconds,
        {},
        mandateVerified
          ? { ...commitment, mandateSource: mandateVerified.mandateSource, requestHash }
          : { ...commitment, requestHash },
      ),
      requestHash,
    );
    const potCli = readPublishablePotCli();
    const digestSalt = responseDigestSalt(signedExportV2, commitment.digestSaltCandidate);

    // --- Final response snapshot (sole return value) ---
    const meta =
      potCli || digestSalt
        ? {
            ...processedResponse.meta,
            ...(potCli ? { pot_cli: potCli } : {}),
            ...(digestSalt ? { digest_salt: digestSalt } : {}),
          }
        : processedResponse.meta;
    const finalResponse = {
      ...processedResponse,
      meta,
      attestation: {
        prepared: true,
        issued: !!attestationResult,
        schema_uid: '0x3945d7be65761ff1a83a4d6e16a7d3adbe6ced982a7e139854b5bfe4c0748d2b',
        claim_hash: attestationData.claimHash,
        evidence_hash: attestationData.evidenceHash,
        ...(attestationResult && {
          uid: attestationResult.uid,
          tx_hash: attestationResult.txHash,
        }),
      },
      billing: {
        price_usd: billingEvent.price_usd,
        settled: paymentResult.paymentMethod === 'x402-facilitator' || paymentResult.paymentMethod === 'intent',
        platform: billingEvent.platform,
        ...(paymentResult.paymentMethod && { payment_method: paymentResult.paymentMethod }),
      },
      ...(signedExport ? { signed_export: signedExport } : {}),
      ...(signedExportV2 ? { signed_export_v2: signedExportV2 } : {}),
    };

    // --- ADR-0020 shadow observability (flag default OFF; never mutates response) ---
    // Hook ONLY after final verdict/snapshot. Fail-open: errors never reach caller.
    try {
      runShadowObservability({
        response: processedResponse,
        request: result.data,
        requestId,
      });
    } catch {
      // intentional swallow — shadow must not affect Sentinel path
    }

    return res.status(200).json(finalResponse);
  } catch (error) {
    console.error(`[sentinel/verify:${requestId}] error:`, error);
    if (isModelConfigError(error)) {
      return res.status(503).json(modelConfigUnavailablePayload(requestId));
    }
    if (isPotCliIntegrityError(error)) {
      return res.status(503).json(potCliIntegrityUnavailablePayload(requestId));
    }
    const message = error instanceof Error ? error.message : 'Internal server error';
    // Never expose internal error details to clients
    const safeMessage = message.includes('SERV') || message.includes('ATTESTER')
      ? 'Verification service temporarily unavailable'
      : message;
    res.status(500).json({ error: safeMessage, code: 'INTERNAL_ERROR', request_id: requestId });
  }
}
