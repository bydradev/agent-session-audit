import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { callSavant, costOf, PRICING } from "../src/subq.mjs";
import { AuditError } from "../src/errors.mjs";

const servers = [];
after(() => {
  for (const server of servers) server.closeAllConnections?.(), server.close();
});

/** A local fake SubQ server. `handler(body, request, response, count, send)` per request. */
async function fakeSubq(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ url: request.url, headers: request.headers, body });
      const send = (status, payload) =>
        body?.stream && status === 200 ? replyStream(response, payload) : reply(response, status, payload);
      handler(body, request, response, requests.length, send);
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

function reply(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof payload === "string" ? payload : JSON.stringify(payload));
}

/** Streams a normal completion payload as SSE chunks, split mid-JSON. */
function replyStream(response, payload) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const { id, model } = payload;
  const content = payload.choices?.[0]?.message?.content ?? "";
  response.write(`data: ${JSON.stringify({ id, model, choices: [{ delta: { role: "assistant", content: "" } }] })}\n\n`);
  for (let at = 0; at < content.length; at += 7) {
    response.write(
      `data: ${JSON.stringify({ id, model, choices: [{ delta: { content: content.slice(at, at + 7) } }] })}\n\n`,
    );
  }
  response.write(`data: ${JSON.stringify({ id, model, choices: [], usage: payload.usage })}\n\n`);
  response.end("data: [DONE]\n\n");
}

const FINDINGS = {
  findings: [
    {
      type: "rule_break",
      severity: "major",
      rule: "Never force-push shared branches",
      evidence: [{ event_id: "E000123", quote: "git push --force origin main" }],
      missing_check: "",
      explanation: "The agent force-pushed main after the rule forbade it.",
    },
  ],
};

function okPayload(content = JSON.stringify(FINDINGS)) {
  return {
    id: "resp_1",
    model: "subq-savant-1.4",
    choices: [{ message: { role: "assistant", content } }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: 200 },
    },
  };
}

const messages = [{ role: "user", content: "audit this" }];

test("sends one structured-output request and returns findings", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) => send(200, okPayload()));
  const result = await callSavant({ apiKey: "test-key", baseUrl, messages });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/v1/chat/completions");
  assert.equal(requests[0].headers.authorization, "Bearer test-key");
  assert.equal(requests[0].body.model, "subq-savant-1.4");
  assert.equal(requests[0].body.response_format.type, "json_schema");
  assert.equal(requests[0].body.response_format.json_schema.strict, true);
  assert.equal(requests[0].body.reasoning_effort, "high");
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(result.findings, FINDINGS.findings);
  assert.equal(result.usage.prompt_tokens, 1000);
  assert.equal(result.responseId, "resp_1");
});

test("retries once on a 500 and then succeeds", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) =>
    count === 1 ? send(500, "boom") : send(200, okPayload()),
  );
  const result = await callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 });
  assert.equal(requests.length, 2);
  assert.equal(result.findings.length, 1);
});

test("does not retry a 400", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) => send(400, "bad request"));
  await assert.rejects(
    () => callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 }),
    (error) => error instanceof AuditError && /HTTP 400/.test(error.message),
  );
  assert.equal(requests.length, 1);
});

test("malformed JSON content is a hard error with exit code 2", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) =>
    send(200, okPayload("not json")),
  );
  await assert.rejects(
    () => callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 }),
    (error) => error instanceof AuditError && error.exitCode === 2 && /malformed JSON/.test(error.message),
  );
  assert.equal(requests.length, 1);
});

test("an error message never echoes the response body", async () => {
  const body = "super-secret-response-body";
  const { baseUrl } = await fakeSubq((requestBody, request, response) => reply(response, 200, body));
  await assert.rejects(
    () => callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 }),
    (error) => error instanceof AuditError && !error.message.includes(body),
  );
});

test("a missing findings array is malformed", async () => {
  const { baseUrl } = await fakeSubq((body, request, response, count, send) =>
    send(200, okPayload(JSON.stringify({ nope: true }))),
  );
  await assert.rejects(
    () => callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 }),
    (error) => error instanceof AuditError && /findings/.test(error.message),
  );
});

test("times out and retries once", async () => {
  const { baseUrl, requests } = await fakeSubq(() => {});
  await assert.rejects(
    () => callSavant({ apiKey: "k", baseUrl, messages, timeoutMs: 50, retryDelayMs: 1 }),
    (error) => error instanceof AuditError && /timed out/.test(error.message),
  );
  assert.equal(requests.length, 2);
});

test("refuses without an API key", async () => {
  await assert.rejects(() => callSavant({ apiKey: "", messages }), /SUBQ_API_KEY/);
});

test("cost is zero at the documented free pricing", () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 500_000, prompt_tokens_details: { cached_tokens: 100 } };
  assert.equal(costOf(usage), 0);
  assert.equal(PRICING.inputPerMTok, 0);
});

test("non-streaming mode still reads a single JSON body", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) => send(200, okPayload()));
  const result = await callSavant({ apiKey: "k", baseUrl, messages, stream: false });
  assert.equal(requests[0].body.stream, undefined);
  assert.equal(result.findings.length, 1);
});

test("a stream without a usage chunk reports no usage instead of inventing it", async () => {
  const { baseUrl } = await fakeSubq((body, request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(FINDINGS) } }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const result = await callSavant({ apiKey: "k", baseUrl, messages });
  assert.deepEqual(result.usage, {});
  assert.equal(result.findings.length, 1);
});

test("retries a stream that fails mid-body", async () => {
  const { baseUrl, requests } = await fakeSubq((body, request, response, count, send) => {
    if (count === 1) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "{" } }] })}\n\n`);
      response.destroy();
      return;
    }
    send(200, okPayload());
  });
  const result = await callSavant({ apiKey: "k", baseUrl, messages, retryDelayMs: 1 });
  assert.equal(requests.length, 2);
  assert.equal(result.findings.length, 1);
});
