import { createHash } from 'node:crypto';

export interface ObservedRow {
  requestSha256: string | null;
  requestBytes: number | null;
  requestedModel: string | null;
  dispatchAtMs: number | null;
  headersAtMs: number | null;
  firstBodyByteAtMs: number | null;
  bodyCompleteAtMs: number | null;
  jsonParsedAtMs: number | null;
  firstContentTokenAtMs: null;
  httpStatus: number | null;
  responseBytes: number | null;
  contentBytes: number | null;
  returnedModel: string | null;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  cachedPromptTokens: number | null;
  providerCostTicks: number | null;
  error: string | null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function makeRow(): ObservedRow {
  return {
    requestSha256: null, requestBytes: null, requestedModel: null,
    dispatchAtMs: null, headersAtMs: null, firstBodyByteAtMs: null,
    bodyCompleteAtMs: null, jsonParsedAtMs: null, firstContentTokenAtMs: null,
    httpStatus: null, responseBytes: null, contentBytes: null,
    returnedModel: null, finishReason: null,
    promptTokens: null, completionTokens: null, reasoningTokens: null,
    cachedPromptTokens: null, providerCostTicks: null, error: null,
  };
}

function readUsage(row: ObservedRow, payload: { usage?: Record<string, unknown>; choices?: { finish_reason?: unknown; message?: { content?: unknown } }[]; model?: unknown }): void {
  const usage = payload.usage;
  const choice = payload.choices?.[0];
  const content = choice?.message?.content;
  row.contentBytes = typeof content === 'string' ? Buffer.byteLength(content) : null;
  row.returnedModel = typeof payload.model === 'string' ? payload.model : null;
  row.finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
  row.promptTokens = count(usage?.prompt_tokens);
  row.completionTokens = count(usage?.completion_tokens);
  const completion = usage?.completion_tokens_details;
  const prompt = usage?.prompt_tokens_details;
  row.reasoningTokens = count(completion && typeof completion === 'object' ? (completion as { reasoning_tokens?: unknown }).reasoning_tokens : null);
  row.cachedPromptTokens = count(prompt && typeof prompt === 'object' ? (prompt as { cached_tokens?: unknown }).cached_tokens : null);
  row.providerCostTicks = count(usage?.cost_in_usd_ticks);
}

async function readJson(response: Response, row: ObservedRow, now: () => number): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body?.getReader();
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength && row.firstBodyByteAtMs === null) row.firstBodyByteAtMs = now();
        bytes += value.byteLength;
        chunks.push(value);
      }
    }
    row.bodyCompleteAtMs = now();
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    row.error = name === 'TimeoutError' || name === 'AbortError' ? 'aborted_body' : 'body_read_error';
    throw error;
  } finally {
    row.responseBytes = bytes;
    reader?.releaseLock();
  }
  let payload: { usage?: Record<string, unknown>; choices?: { finish_reason?: unknown; message?: { content?: unknown } }[]; model?: unknown };
  try {
    const text = new TextDecoder().decode(Buffer.concat(chunks, bytes));
    payload = JSON.parse(text) as typeof payload;
  } catch (error) {
    row.error = 'malformed_json';
    throw error;
  }
  row.jsonParsedAtMs = now();
  readUsage(row, payload);
  return payload;
}

/** One observation per dispatch. now() is the run's monotonic clock. Authorization headers are not stored. */
export function createObservedFetch(fetchFn: typeof fetch, now: () => number = () => performance.now()): { row: ObservedRow; fetchImpl: typeof fetch } {
  const row = makeRow();
  const fetchImpl: typeof fetch = async (url, init) => {
    if (row.dispatchAtMs !== null) throw new Error('One observation per dispatch');
    if (typeof init?.body !== 'string') throw new TypeError('Expected a serialized JSON request');
    row.requestSha256 = createHash('sha256').update(init.body).digest('hex');
    row.requestBytes = Buffer.byteLength(init.body);
    const body = JSON.parse(init.body) as { model?: unknown };
    row.requestedModel = typeof body.model === 'string' ? body.model : null;
    row.dispatchAtMs = now();
    let response: Response;
    try {
      response = await fetchFn(url, init);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      row.error = name === 'TimeoutError' || name === 'AbortError' ? 'aborted_fetch' : 'fetch_error';
      throw error;
    }
    row.headersAtMs = now();
    row.httpStatus = response.status;
    if (!response.ok) row.error = 'http_error';
    return new Proxy(response, {
      get(target, name) {
        if (name === 'json') return () => readJson(target, row, now);
        const value = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  return { row, fetchImpl };
}
