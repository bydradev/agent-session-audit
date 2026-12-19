// SubQ Savant client: one JSON-schema request per audit, with a request
// timeout, one retry on a retryable failure, and exit code 2 on malformed
// output. Facts below were verified against docs.subq.ai on 2026-12-16:
// base URL https://api.subq.ai/v1, model subq-savant-1.4 (alias
// subq-savant-latest), 4M-token context, `response_format` json_schema
// structured output, reasoning effort low/high/max, and free list pricing.

import { AuditError } from "./errors.mjs";
import { FINDINGS_SCHEMA, malformedReason } from "./schema.mjs";
import { byteLength, estimateTokens } from "./tokens.mjs";

export const DEFAULT_BASE_URL = "https://api.subq.ai/v1";
export const DEFAULT_MODEL = "subq-savant-1.4";
export const MAX_CONTEXT = 4_000_000;
export const OUTPUT_RESERVE = 65_536;
/** --effort's default, and the effort the published recall results were measured at. */
export const DEFAULT_EFFORT = "high";

/**
 * The effort as the preview, summary and reports show it: "high (default)"
 * when it is the default (given or not), else the level alone ("max").
 */
export function effortLabel(effort) {
  return effort === DEFAULT_EFFORT ? `${effort} (default)` : String(effort);
}

// docs.subq.ai/using-the-api/models, read 2026-12-18: Savant 1.4 lists every
// rate as Free, and rates are the same at any prompt length.
export const PRICING = Object.freeze({
  source: "https://docs.subq.ai/using-the-api/models",
  checked: "2026-12-18",
  inputPerMTok: 0,
  cachedInputPerMTok: 0,
  outputPerMTok: 0,
});

export function costOf(usage, pricing = PRICING) {
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const input = Math.max(0, (usage?.prompt_tokens ?? 0) - cached);
  const output = usage?.completion_tokens ?? 0;
  return (
    (input / 1e6) * pricing.inputPerMTok +
    (cached / 1e6) * pricing.cachedInputPerMTok +
    (output / 1e6) * pricing.outputPerMTok
  );
}

function retryable(error) {
  return Boolean(error?.retryable);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads an SSE chat-completions response and returns the accumulated content
 * and usage. Streaming keeps the connection active while a long answer is
 * generated; a non-streaming request can be cut by an intermediary after a few
 * minutes on a very large prompt.
 */
async function readStream(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = null;
  let id;
  let model;
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      id ??= event.id;
      model ??= event.model;
      for (const choice of event.choices ?? []) content += choice.delta?.content ?? "";
      if (event.usage) usage = event.usage;
    }
  }
  return { content, usage: usage ?? {}, id, model };
}

/**
 * Calls Savant once (with at most one retry) and returns validated findings.
 *
 * @returns {Promise<{findings: object[], usage: object, model: string,
 *   durationMs: number, responseId: string|undefined}>}
 */
export async function callSavant({
  apiKey,
  baseUrl = DEFAULT_BASE_URL,
  model = DEFAULT_MODEL,
  messages,
  schema = FINDINGS_SCHEMA,
  validate = (parsed) => malformedReason(parsed),
  timeoutMs = 1_800_000,
  maxTokens = OUTPUT_RESERVE,
  effort = DEFAULT_EFFORT,
  fetchImpl = globalThis.fetch,
  retryDelayMs = 2_000,
  stream = true,
  signal,
  beforeSend,
}) {
  if (!apiKey) {
    throw new AuditError("SUBQ_API_KEY is not set; export it or point the CLI at your key file");
  }
  if (typeof fetchImpl !== "function") {
    throw new AuditError("this Node.js has no fetch; use Node.js 20.3 or newer");
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AuditError("callSavant needs a non-empty messages array");
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = JSON.stringify({
    model,
    messages,
    max_tokens: maxTokens,
    reasoning_effort: effort,
    response_format: {
      type: "json_schema",
      json_schema: { name: "session_audit", strict: true, schema },
    },
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  });

  // The estimated input of this request, for the caller's pacing
  // (`beforeSend` runs before every send, the automatic retry included).
  const inputEstimate = estimateTokens(messages.reduce((sum, message) => sum + byteLength(String(message.content ?? "")), 0));
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      await sleep(retryDelayMs);
    }
    if (beforeSend) await beforeSend(inputEstimate);
    const started = Date.now();
    let response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      const reason = error?.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : error?.message;
      lastError = new AuditError(`SubQ request failed: ${reason}`, { cause: error });
      lastError.retryable = true;
      continue;
    }

    if (!response.ok) {
      const text = await response.text();
      lastError = new AuditError(`SubQ returned HTTP ${response.status}: ${text.slice(0, 500)}`);
      lastError.retryable = response.status === 429 || response.status >= 500;
      if (!lastError.retryable) throw lastError;
      continue;
    }

    let reply;
    if (stream) {
      try {
        reply = await readStream(response);
      } catch (error) {
        // A dropped connection or a timeout mid-stream is retryable, and must
        // reach the user as an AuditError, not a raw stack trace.
        const reason = error?.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : (error?.message ?? String(error));
        lastError = new AuditError(`SubQ stream failed: ${reason}`, { cause: error });
        lastError.retryable = true;
        continue;
      }
    } else {
      const text = await response.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new AuditError("SubQ returned a non-JSON body");
      }
      reply = {
        content: payload?.choices?.[0]?.message?.content,
        usage: payload?.usage ?? {},
        id: payload?.id,
        model: payload?.model,
      };
    }
    const content = reply.content;
    if (typeof content !== "string") {
      throw new AuditError("SubQ returned no message content");
    }
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      const error = new AuditError("Savant returned malformed JSON");
      error.usage = reply.usage;
      throw error;
    }
    const reason = validate(parsed);
    if (reason) {
      const error = new AuditError(`Savant returned malformed output: ${reason}`);
      error.usage = reply.usage;
      throw error;
    }
    return {
      findings: parsed.findings,
      data: parsed,
      usage: reply.usage,
      model: reply.model ?? model,
      durationMs: Date.now() - started,
      responseId: reply.id,
    };
  }
  throw lastError ?? new AuditError("SubQ request failed");
}
