// Savant can answer a long request at once without reviewing it: no findings
// and a few hundred completion tokens. These tests pin how a read is asked
// again, how it is reported, and that a first answer with findings is never
// retried (the guarantee for the published recall runs).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { answeredAtOnce, atOnceThreshold } from "../src/audit.mjs";
import { buildEvents } from "../src/events.mjs";
import { createPacer } from "../src/pace.mjs";
import { REPEATED_QUESTION } from "../src/pack.mjs";
import { parseTranscriptFile } from "../src/transcripts/index.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const KEY_ENV = { SUBQ_API_KEY: "test-key" };

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

const { events } = buildEvents([{ path: FIXTURE, source: "lead", records: parseTranscriptFile(FIXTURE).records }]);
const first = events[0];
const FINDING = {
  type: "rule_break",
  severity: "major",
  rule: "Do not skip the check",
  evidence: [{ event_id: first.id, quote: first.text.slice(0, Math.min(40, first.text.length)) }],
  missing_check: "",
  explanation: "The event shows it.",
};

// `answers[n]` is the n-th reply: { findings, completion }. The last one
// repeats once the list runs out.
async function fakeSubq(answers) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const answer = answers[Math.min(requests.length, answers.length) - 1];
      const id = `resp_${requests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, model: "subq-savant-1.4", choices: [{ delta: { content: JSON.stringify({ findings: answer.findings }) } }] })}\n\n`);
      const usage = { prompt_tokens: 100, completion_tokens: answer.completion, total_tokens: 100 + answer.completion };
      response.write(`data: ${JSON.stringify({ id, choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function audit(answers, extra = []) {
  const out = mkdtempSync(join(tmpdir(), "audit-retry-"));
  const subq = await fakeSubq(answers);
  const stdout = sink();
  const stderr = sink();
  const progress = [];
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, `--html=${join(out, "audit.html")}`, ...extra], {
      stdout,
      stderr,
      env: KEY_ENV,
      onProgress: (event) => progress.push(event),
    });
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    const markdown = readFileSync(join(out, "audit.md"), "utf8");
    const html = readFileSync(join(out, "audit.html"), "utf8");
    return { code, stdout: stdout.text, stderr: stderr.text, requests: subq.requests, json, markdown, html, progress };
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
}

const userText = (request) => request.messages.find((message) => message.role === "user").content;

test("a first answer with findings makes exactly one request, without the repeated question", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [FINDING], completion: 10 }]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 1);
  assert.ok(!userText(run.requests[0]).includes("Task (repeated)"));
  assert.ok(userText(run.requests[0]).endsWith(events.at(-1).text));
  assert.equal(run.json.reviewed, true);
  assert.equal(run.json.reads.length, 1);
  assert.deepEqual(
    { ...run.json.reads[0], attempts: undefined },
    { arm: "full", budget: null, label: "Whole session", reviewed: true, atOnceBelow: 1000, attempts: undefined, repairCalls: 0, repairSkipped: 0, repairFailed: 0, promptTokens: 100, completionTokens: 10, seconds: run.json.reads[0].seconds },
  );
  assert.equal(run.json.reads[0].attempts.length, 1);
  assert.equal(run.json.reads[0].attempts[0].answeredAtOnce, false);
  assert.equal(run.json.reads[0].attempts[0].questionRepeated, false);
  assert.equal(run.json.reads[0].attempts[0].findings, 1);
});

test("a quick empty answer is asked again with the question repeated after the events", { timeout: 20_000 }, async () => {
  const run = await audit([
    { findings: [], completion: 84 },
    { findings: [FINDING], completion: 20_000 },
  ]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 2);
  // The first request is the plain one; the retry ends with the question.
  assert.ok(!userText(run.requests[0]).includes("Task (repeated)"));
  assert.ok(userText(run.requests[1]).endsWith(`\n\n${REPEATED_QUESTION}`));
  assert.equal(userText(run.requests[1]), `${userText(run.requests[0])}\n\n${REPEATED_QUESTION}`);
  assert.deepEqual(run.requests[1].messages[0], run.requests[0].messages[0]);
  const read = run.json.reads[0];
  assert.equal(read.reviewed, true);
  assert.deepEqual(
    read.attempts.map(({ completionTokens, findings, answeredAtOnce, questionRepeated }) => ({ completionTokens, findings, answeredAtOnce, questionRepeated })),
    [
      { completionTokens: 84, findings: 0, answeredAtOnce: true, questionRepeated: false },
      { completionTokens: 20_000, findings: 1, answeredAtOnce: false, questionRepeated: true },
    ],
  );
  assert.equal(read.completionTokens, 20_084);
  assert.equal(read.promptTokens, 200);
  assert.equal(run.json.calls, 2);
  assert.match(run.markdown, /Whole session: reviewed, 2 attempts \(1 answered at once\)/);
  assert.ok(run.progress.some((event) => event.phase === "retry" && event.attempt === 1 && event.completionTokens === 84));
  assert.ok(run.progress.some((event) => event.phase === "start" && event.attempt === 2 && event.attempts === 5));
});

test("five quick empty answers: not reviewed, exit 2, never 'no findings'", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [], completion: 84 }]);
  assert.equal(run.code, 2);
  assert.equal(run.requests.length, 5);
  for (const request of run.requests.slice(1)) assert.ok(userText(request).endsWith(REPEATED_QUESTION));
  assert.match(run.stderr, /Savant returned without reviewing the session after 5 attempts/);
  assert.match(run.stdout, /Savant returned without reviewing the session/);
  assert.match(run.markdown, /Savant returned without reviewing the session/);
  assert.equal(run.json.reviewed, false);
  assert.equal(run.json.reads[0].reviewed, false);
  assert.equal(run.json.reads[0].attempts.length, 5);
  assert.ok(run.json.reads[0].attempts.every((attempt) => attempt.answeredAtOnce));
  for (const text of [run.stdout, run.stderr, run.markdown]) assert.doesNotMatch(text, /no (verified )?findings/i);
  assert.match(run.html, /"reviewed":false/);
});

test("the terminal progress says an attempt answered at once and that it asks again", { timeout: 20_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-retry-"));
  const subq = await fakeSubq([{ findings: [], completion: 84 }, { findings: [FINDING], completion: 20_000 }]);
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], { stdout, stderr: sink(), env: KEY_ENV });
    assert.equal(code, 1);
    assert.match(stdout.text, /attempt 1 of 5 answered at once \(empty, 84 output tokens\); asking again, attempt 2 of 5/);
    assert.match(stdout.text, /Reading the whole session \(attempt 2 of 5\)/);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("an empty answer with 1,000 or more completion tokens is a reviewed 'no findings'", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [], completion: 1000 }]);
  assert.equal(run.code, 0);
  assert.equal(run.requests.length, 1);
  assert.equal(run.json.reviewed, true);
  assert.match(run.stdout, /no verified findings/);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 999 } }), true);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 1000 } }), false);
  // Up to 500K estimated tokens the bar is 1,000; over it, 5,000.
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 999 } }, 400_000), true);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 1000 } }, 400_000), false);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 4999 } }, 500_000), false);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 4999 } }, 600_000), true);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 5000 } }, 600_000), false);
  assert.equal(answeredAtOnce({ findings: [], usage: { completion_tokens: 1822 } }, 2_300_000), true);
  assert.equal(atOnceThreshold(500_000), 1000);
  assert.equal(atOnceThreshold(500_001), 5000);
  assert.equal(answeredAtOnce({ findings: [FINDING], usage: { completion_tokens: 5 } }), false);
  // No measured usage: nothing to judge by, so the answer stands.
  assert.equal(answeredAtOnce({ findings: [], usage: {} }), false);
});

test("a cut read that is never reviewed is reported as such, not as lost findings by a reviewed read", { timeout: 20_000 }, async () => {
  // The whole session reviews (findings); every later call answers at once.
  const run = await audit([{ findings: [FINDING], completion: 20_000 }, { findings: [], completion: 50 }], ["--compare", "--compare-budgets", "30"]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 6);
  assert.equal(run.json.reads.length, 2);
  assert.deepEqual(run.json.reads.map((read) => [read.arm, read.budget, read.label, read.reviewed]), [
    ["full", null, "Whole session", true],
    ["cut", 30, "First 30 of the session (573 with rules and diff)", false],
  ]);
  assert.equal(run.json.comparison[0].notReviewed, true);
  assert.match(run.json.comparison[0].error, /without reviewing the cut read/);
  assert.match(run.markdown, /without reviewing the cut read/);
});

test("in the guided flow a never-reviewed session is a plain message, still exit 2", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "audit-retry-root-"));
  const subq = await fakeSubq([{ findings: [], completion: 84 }]);
  try {
    const stdout = sink();
    const stderr = sink();
    const code = await main(["--demo", "quick", "--base-url", subq.baseUrl, "--format", "none"], { stdout, stderr, env: KEY_ENV, tmpDir: root });
    assert.equal(code, 2);
    assert.equal(subq.requests.length, 5);
    assert.match(
      stdout.text,
      /Savant returned without reviewing the session after 5 attempts: each answered at once, with an empty list in under 1,000 output tokens\. This is not a verdict on the session\. Running the audit again may work\./,
    );
    assert.doesNotMatch(stderr.text, /agent-session-audit:|error/i);
    assert.doesNotMatch(stdout.text, /no (verified )?findings;|error/i);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    subq.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the pacer keeps any 60-second window at or under 4.0M estimated input tokens", async () => {
  let clock = 0;
  const waits = [];
  const pacer = createPacer({ now: () => clock, sleep: async (ms) => { clock += ms; } });
  // A 2.3M request answered in 10 s, then two retries: the second would already pass 4.0M.
  assert.equal(await pacer.wait(2_300_000), 0);
  clock += 10_000;
  assert.equal(pacer.delayFor(2_300_000), 50_000);
  assert.equal(await pacer.wait(2_300_000, (ms) => waits.push(ms)), 50_000);
  assert.deepEqual(waits, [50_000]);
  assert.equal(clock, 60_000);
  clock += 5_000;
  // The second is still in the window: the third waits for it to leave.
  assert.equal(await pacer.wait(2_300_000, (ms) => waits.push(ms)), 55_000);
  assert.equal(clock, 120_000);
  // Small requests fit beside a large one.
  assert.equal(pacer.delayFor(1_700_000), 0);
  assert.equal(pacer.delayFor(1_700_001), 60_000);
});

test("a run that must wait says so in the progress line", { timeout: 20_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-retry-"));
  const subq = await fakeSubq([{ findings: [], completion: 84 }, { findings: [FINDING], completion: 20_000 }]);
  let clock = 0;
  const slept = [];
  // A tiny limit makes the fixture's second request wait, on a fake clock.
  const pacer = createPacer({ limit: 1000, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } });
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], { stdout, stderr: sink(), env: KEY_ENV, pacer });
    assert.equal(code, 1);
    assert.deepEqual(slept, [60_000]);
    assert.match(stdout.text, /waiting 60s +to stay under SubQ's 5M input tokens a minute/);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});
