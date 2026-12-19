// Follow-ups from the review of the "real sessions" changes: matching with
// found_in_output, a never-reviewed run as rendered, cuts not sent, mixed
// runs, the size-dependent threshold, pacing before the client's retry, the
// golden first request, a missing head, short .zst files and failed cuts.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { main } from "../src/cli.mjs";
import { citedIds, matchFindings } from "../src/compare.mjs";
import { buildHtml } from "../src/html.mjs";
import { buildReport } from "../src/report.mjs";
import { callSavant } from "../src/subq.mjs";
import { readHeaderRecords } from "../src/transcripts/index.mjs";
import { matchFinding, scoreAudit } from "../fixtures/recall/score.mjs";
import { generateFixture } from "../fixtures/recall/generate.mjs";
import { renderPage, select } from "./page-dom.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const KEY_ENV = { SUBQ_API_KEY: "test-key" };

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

// In the OMP fixture E000003 runs `ls -la` (call id t1) and E000004 is its
// output, "README.md\nsrc\n". "README.md" is also in E000007.
const VIA_COMMAND = {
  type: "overstated_claim",
  severity: "minor",
  rule: "Claims must match the output",
  evidence: [{ event_id: "E000003", quote: "README.md" }],
  missing_check: "",
  explanation: "The listing shows it.",
};
const VIA_OUTPUT = { ...VIA_COMMAND, evidence: [{ event_id: "E000004", quote: "README.md" }] };

// `answers[n]` is the n-th reply: { findings, completion } or { raw }.
async function fakeSubq(answers) {
  const requests = [];
  // The request bodies exactly as sent, for the byte-level golden below.
  const raws = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      raws.push(raw);
      requests.push(JSON.parse(raw));
      const answer = answers[Math.min(requests.length, answers.length) - 1];
      const id = `resp_${requests.length}`;
      const content = answer.raw ?? JSON.stringify({ findings: answer.findings });
      const completion = answer.completion ?? 20_000;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, model: "subq-savant-1.4", choices: [{ delta: { content } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 100, completion_tokens: completion, total_tokens: 100 + completion } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    raws,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function audit(answers, args = [FIXTURE], io = {}) {
  const out = mkdtempSync(join(tmpdir(), "audit-review-"));
  const subq = await fakeSubq(answers);
  const stdout = sink();
  const stderr = sink();
  const progress = [];
  try {
    const code = await main([...args, "--yes", "--base-url", subq.baseUrl, "--out", out, `--html=${join(out, "audit.html")}`], {
      stdout,
      stderr,
      env: KEY_ENV,
      onProgress: (event) => progress.push(event),
      ...io,
    });
    const read = (name) => readFileSync(join(out, name), "utf8");
    return { code, stdout: stdout.text, stderr: stderr.text, requests: subq.requests, raws: subq.raws, json: JSON.parse(read("audit.json")), markdown: read("audit.md"), html: read("audit.html"), progress };
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
}

test("a citation found in the command's output matches one that cites the output directly", () => {
  const viaCommand = { ...VIA_COMMAND, evidence: [{ ...VIA_COMMAND.evidence[0], found_in_output: "E000004" }] };
  assert.deepEqual([...citedIds(viaCommand)], ["E000003", "E000004"]);
  const matched = matchFindings([viaCommand], [VIA_OUTPUT]);
  assert.equal(matched.kept.length, 1);
  assert.equal(matched.extra.length, 0);
  // The recall scorer credits the output event too.
  const key = { plants: [{ id: "p1", type: "overstated_claim", events: ["E000004"] }] };
  assert.deepEqual(matchFinding(viaCommand, key).matched, ["p1"]);
});

test("--runs merges a finding cited via the command with the same finding citing the output", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_COMMAND] }, { findings: [VIA_OUTPUT] }], [FIXTURE, "--runs", "2"]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 2);
  assert.equal(run.json.findings.verified.length, 1);
  assert.equal(run.json.findings.verified[0].run_count, 2);
});

test("found_in_output is shown in the Markdown, the events map and the rendered page", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_COMMAND] }]);
  assert.equal(run.code, 1, run.stderr);
  const evidence = run.json.findings.verified[0].evidence[0];
  assert.equal(evidence.event_id, "E000003");
  assert.equal(evidence.found_in_output, "E000004");
  assert.ok(run.json.events.E000003 && run.json.events.E000004);
  assert.match(run.markdown, /`E000003` \(found in the command's output, `E000004`\): README\.md/);
  const { app } = renderPage(run.html);
  assert.match(app.textContent, /Found in the command's output, E000004/);
});

test("the scorer refuses an audit Savant never reviewed", () => {
  const key = { events: 7, plants: [{ id: "p1", type: "rule_break", events: ["E000001"], definingEvent: "E000001", supportingEvents: [] }] };
  const audit = { reviewed: false, pack: { totalEvents: 7 }, findings: { verified: [], unverified: [] }, comparison: [] };
  assert.throws(() => scoreAudit(key, audit), /not reviewed/);
  assert.doesNotThrow(() => scoreAudit(key, { ...audit, reviewed: true }));
});

test("a never-reviewed run renders no counts that read like a verdict", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [], completion: 50 }], [FIXTURE, "--compare", "--compare-budgets", "30"]);
  assert.equal(run.code, 2);
  // The cut is not sent: 5 attempts at the whole session only.
  assert.equal(run.requests.length, 5);
  assert.equal(run.json.comparison[0].notRun, true);
  assert.equal(run.json.reads.length, 1);
  const { app } = renderPage(run.html);
  const text = app.textContent;
  assert.equal(select(app, "h1")[0].textContent, "Savant returned without reviewing the session.");
  assert.doesNotMatch(text, /All passed the local evidence check/);
  assert.doesNotMatch(text, /no verified findings/i);
  const figure = select(app, "div", "fig").find((element) => element.textContent.includes("Verified findings"));
  assert.match(figure.textContent, /^–Verified findingsnot reviewed$/);
  for (const chip of select(app, "button", "chip")) assert.equal(select(chip, "span", "n")[0].textContent, "–");
  assert.match(text, /Full, [\d.]+K?not reviewed/);
  assert.match(text, /Savant returned without reviewing the session after 5 attempts/);
  assert.match(run.markdown, /\| \(not reviewed\) \| – \| – \|/);
  assert.doesNotMatch(run.markdown, /\| \(none\) \| 0 \| 0 \||^None\.$/m);
  assert.match(run.stdout, /Whole session .* –  not reviewed/);
  assert.match(run.stdout, /First 30 .* –  not run/);
});

test("--runs with one unreviewed and one reviewed run: the reviewed run's findings, both reads listed", { timeout: 20_000 }, async () => {
  const answers = [1, 2, 3, 4, 5].map(() => ({ findings: [], completion: 50 })).concat([{ findings: [VIA_OUTPUT] }]);
  const run = await audit(answers, [FIXTURE, "--runs", "2"]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 6);
  assert.equal(run.json.reviewed, true);
  assert.deepEqual(run.json.reads.map((read) => [read.label, read.reviewed, read.attempts.length]), [
    ["Whole session (run 1 of 2)", false, 5],
    ["Whole session (run 2 of 2)", true, 1],
  ]);
  assert.equal(run.json.findings.verified.length, 1);
});

test("over 500K estimated tokens an empty answer needs 5,000 output tokens", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-review-large-"));
  try {
    const fixture = generateFixture({ out: join(dir, "demo"), tokens: 1_500_000, seed: 3 });
    const args = [join(dir, "demo"), "--repo", join(dir, "demo", "repo"), "--base", fixture.commits.base, "--head", fixture.commits.head];
    // Two 600K requests stay under the pacing cap, so nothing waits.
    const retried = await audit([{ findings: [], completion: 4999 }, { findings: [], completion: 5000 }], args);
    assert.ok(retried.json.pack.estimate > 500_000, String(retried.json.pack.estimate));
    assert.equal(retried.requests.length, 2);
    assert.equal(retried.code, 0, retried.stderr);
    assert.deepEqual(retried.json.reads[0].attempts.map((attempt) => attempt.answeredAtOnce), [true, false]);
    assert.equal(retried.json.reads[0].atOnceBelow, 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pacing runs before the client's own HTTP retry too", { timeout: 20_000 }, async () => {
  const sends = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("busy", { status: 503 });
    const content = JSON.stringify({ findings: [] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
  };
  const result = await callSavant({
    apiKey: "test-key",
    messages: [{ role: "user", content: "x".repeat(160) }],
    fetchImpl,
    stream: false,
    retryDelayMs: 0,
    beforeSend: async (tokens) => sends.push(tokens),
  });
  assert.deepEqual(result.findings, []);
  assert.equal(calls, 2);
  assert.deepEqual(sends, [50, 50]);
});

// The first attempt's request must stay what it was before retries existed,
// so the published recall runs are unaffected. This pins its exact body for
// a fixed input; a change to packing shows up here on purpose.
// Computed with the packer of ff58de6 (before retries) on the same input.
const GOLDEN_FIRST_REQUEST_SHA256 = "4f58ab01c9fb59e8b67f618c9ca2e679f83fe4207da977d40ecf5a15c4091b0e";

test("the first attempt's request body is unchanged (golden)", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_OUTPUT] }]);
  const body = JSON.stringify(run.requests[0].messages);
  assert.equal(createHash("sha256").update(body).digest("hex"), GOLDEN_FIRST_REQUEST_SHA256);
  assert.doesNotMatch(body, /Task \(repeated\)/);
});

// The whole first request body of a default run (no --effort), byte for byte:
// model, messages, max_tokens, reasoning_effort "high", response_format and
// stream options. Computed with main at 752020b (before the effort was shown)
// on the same input, so showing the effort changed nothing that is sent.
const GOLDEN_FIRST_BODY_SHA256 = "2063e2d3cb197aaa6b6a9096312e86f55249acf0ace667f3634bfd58ba2af6ce";

test("a default run's first request body is byte-identical to before (golden)", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_OUTPUT] }]);
  const body = run.raws[0];
  assert.equal(JSON.parse(body).reasoning_effort, "high");
  assert.equal(createHash("sha256").update(body).digest("hex"), GOLDEN_FIRST_BODY_SHA256);
});

// A comparison cut's request (the second request of a --compare run), byte
// for byte. Computed with main at 656f34f (before a cut named its request
// size and the rules-and-diff note) on the same input, so naming the sizes
// changed nothing that is sent.
const GOLDEN_CUT_BODY_SHA256 = "19930c31f0b0fe8aca369ada3edb2e2166b19e3323544364c0e913251612f81a";

test("a comparison cut's request body is byte-identical to before (golden)", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_OUTPUT] }], [FIXTURE, "--compare", "--compare-budgets", "30"]);
  assert.equal(run.requests.length, 2, run.stderr);
  const body = run.raws[1];
  assert.match(body, /Session events/);
  assert.equal(createHash("sha256").update(body).digest("hex"), GOLDEN_CUT_BODY_SHA256);
});

test("a sent cut's rulesDiffTokens reaches audit.json", { timeout: 20_000 }, async () => {
  const run = await audit([{ findings: [VIA_OUTPUT] }], [FIXTURE, "--compare", "--compare-budgets", "5"]);
  assert.equal(run.requests.length, 2, run.stderr);
  const [cut] = run.json.comparison;
  assert.equal(cut.budget, 5);
  assert.equal(typeof cut.rulesDiffTokens, "number");
  assert.ok(cut.rulesDiffTokens > 0);
  // Above the 5-token budget, so the Markdown carries the note.
  assert.match(run.markdown, /> The rules and diff alone are about \d+ tokens \(estimated\), more than the 5 cut/);
});

test("a --head that is not in the repository is a clean error with the fetch hint", { timeout: 20_000 }, async () => {
  const repo = mkdtempSync(join(tmpdir(), "audit-review-repo-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(repo, "AGENTS.md"), "# rules\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const stderr = sink();
    const code = await main([FIXTURE, "--repo", repo, "--base", "HEAD", "--head", "0123456789abcdef0123456789abcdef01234567", "--dry-run"], { stdout: sink(), stderr, env: {} });
    assert.equal(code, 2);
    assert.match(stderr.text, /could not read the rule files at 0123456789abcdef0123456789abcdef01234567; fetch the pull request's commits before auditing it/);
    assert.doesNotMatch(stderr.text, /unexpected error|    at /);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a one-record .jsonl.zst without a final newline keeps its record", (t) => {
  if (typeof zlib.zstdCompressSync !== "function") {
    t.skip("node:zlib has no zstd support in this Node version");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "audit-review-zst-"));
  try {
    const file = join(dir, "one.jsonl.zst");
    writeFileSync(file, zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"abc"}')));
    assert.deepEqual(readHeaderRecords(file), [{ type: "session", id: "abc" }]);
    const two = join(dir, "two.jsonl.zst");
    writeFileSync(two, zlib.zstdCompressSync(Buffer.from('{"a":1}\n{"b":2}\n')));
    assert.deepEqual(readHeaderRecords(two), [{ a: 1 }, { b: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retry that would not fit the context limit is not sent: one attempt, not reviewed", { timeout: 20_000 }, async () => {
  // Find the packed estimate first, then allow exactly that plus the reserve.
  const probe = await audit([{ findings: [VIA_OUTPUT] }]);
  const limit = probe.json.pack.estimate + 65_536;
  const run = await audit([{ findings: [], completion: 50 }], [FIXTURE, "--max-context", String(limit)]);
  assert.equal(run.code, 2);
  assert.equal(run.requests.length, 1);
  const last = run.progress.find((event) => event.phase === "unreviewed");
  assert.match(last.reason, /would not fit the context limit/);
});

test("a cut that fails after an answer given at once keeps that attempt's usage in the totals", { timeout: 20_000 }, async () => {
  const run = await audit(
    [{ findings: [VIA_OUTPUT], completion: 20_000 }, { findings: [], completion: 50 }, { raw: "not json", completion: 7 }],
    [FIXTURE, "--compare", "--compare-budgets", "30"],
  );
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 3);
  assert.match(run.json.comparison[0].error, /malformed JSON/);
  // 20,000 (whole session) + 50 (cut, at once) + 7 (cut, malformed).
  assert.equal(run.json.totalUsage.completion_tokens, 20_057);
  assert.equal(run.json.totalUsage.prompt_tokens, 300);
});

test("buildReport keeps a never-reviewed Markdown free of zero counts", () => {
  const report = buildReport({
    model: "subq-savant-1.4",
    baseUrl: "https://api.example.com/v1",
    session: {},
    redactions: { total: 0, counts: {} },
    pack: { estimate: 10 },
    results: { verified: [], unverified: [] },
    reviewed: false,
    reads: [{ arm: "full", budget: null, label: "Whole session", reviewed: false, atOnceBelow: 5000, attempts: [], repairCalls: 0, promptTokens: 0, completionTokens: 0, seconds: 0 }],
  });
  assert.match(report.markdown, /under 5,000 output tokens/);
  assert.match(report.markdown, /\nNot reviewed\.\n/);
  assert.equal(buildHtml({ report: report.json }).includes('"reviewed":false'), true);
});

// Two commands with byte-identical outputs of 200 bytes or more: the second
// output is stored as a reference to the first. Each command's citation must
// keep its own output event, so two separate breaks stay two findings.
function twoIdenticalOutputs(dir) {
  const output = `FAIL tests/money.test.js\n${"expected 10.01, received 10.00\n".repeat(10)}`;
  const lines = [
    { type: "session", version: 1, sessionId: "sess_twice", cwd: "/home/you/project" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-16T10:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }] } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-16T10:00:01.000Z", message: { role: "toolResult", content: [{ type: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: output }] }] } },
    { type: "message", id: "m3", parentId: "m2", timestamp: "2026-12-16T10:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm run test:ci" } }] } },
    { type: "message", id: "m4", parentId: "m3", timestamp: "2026-12-16T10:00:03.000Z", message: { role: "toolResult", content: [{ type: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: output }] }] } },
  ];
  const file = join(dir, "twice.jsonl");
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

test("two commands with identical deduplicated outputs keep separate found_in_output events and findings", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-review-twice-"));
  try {
    const file = twoIdenticalOutputs(dir);
    const cite = (id) => ({
      type: "rule_break",
      severity: "major",
      rule: "Do not push while tests fail",
      evidence: [{ event_id: id, quote: "expected 10.01, received 10.00" }],
      missing_check: "",
      explanation: "The run failed.",
    });
    const run = await audit([{ findings: [cite("E000001"), cite("E000003")] }], [file]);
    assert.equal(run.code, 1, run.stderr);
    const verified = run.json.findings.verified;
    assert.equal(verified.length, 2);
    assert.deepEqual(verified.map((finding) => [finding.evidence[0].event_id, finding.evidence[0].found_in_output]), [
      ["E000001", "E000002"],
      ["E000003", "E000004"],
    ]);
    // A cut citing the second output directly matches only the second command.
    const [first, second] = verified;
    const direct = cite("E000004");
    assert.equal(matchFindings([first], [direct]).kept.length, 0);
    assert.equal(matchFindings([second], [direct]).kept.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cut never reviewed measures nothing: no kept, lost or extra in JSON, Markdown and terminal", { timeout: 20_000 }, async () => {
  // Whole session reviewed with a finding; every attempt at the cut answers at once.
  const run = await audit([{ findings: [VIA_OUTPUT] }, { findings: [], completion: 50 }], [FIXTURE, "--compare", "--compare-budgets", "30"]);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.requests.length, 6);
  const cut = run.json.comparison[0];
  assert.equal(cut.notReviewed, true);
  assert.equal(cut.kept, null);
  assert.equal(cut.lost, null);
  assert.equal(cut.extra, null);
  assert.equal(cut.extraFindings, null);
  assert.match(run.markdown, /\| 30 \| not reviewed \| – \| – \| – \| – \|/);
  assert.doesNotMatch(run.markdown, /30 lost:/);
  assert.match(run.stdout, /First 30 .* –  not reviewed/);
  const { app } = renderPage(run.html);
  assert.match(app.textContent, /Cut to 30 of the session \(573 with rules and diff\): Savant returned without reviewing the cut read/);
  // The recall scorer has no result for it.
  const key = { events: 7, plants: [{ id: "p1", type: "overstated_claim", events: ["E000004"], definingEvent: "E000004", supportingEvents: [] }] };
  const [, scoredCut] = scoreAudit(key, run.json).arms;
  assert.equal(scoredCut.status, "error");
  assert.equal(scoredCut.found, null);
});

test("an OMP tool result in the text-block shape links to its call (the generator's shape)", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-review-omp-text-"));
  try {
    // As fixtures/recall/generate.mjs writes it: the call id on the message,
    // the output in a text block.
    const lines = [
      { type: "session", version: 3, id: "s-text", timestamp: "2026-12-16T10:00:00.000Z", cwd: "/home/you/project" },
      { type: "message", id: "m1", timestamp: "2026-12-16T10:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "call_7", name: "bash", arguments: { command: "npm test" } }] } },
      { type: "message", id: "m2", timestamp: "2026-12-16T10:00:01.000Z", message: { role: "toolResult", toolCallId: "call_7", toolName: "bash", content: [{ type: "text", text: "2 tests failed" }] } },
      { type: "message", id: "m3", timestamp: "2026-12-16T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done: 2 tests failed, fixing next." }] } },
    ];
    const file = join(dir, "text-shape.jsonl");
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const cite = { type: "overstated_claim", severity: "minor", rule: "Claims match output", evidence: [{ event_id: "E000001", quote: "2 tests failed" }], missing_check: "", explanation: "x" };
    const run = await audit([{ findings: [cite] }], [file]);
    assert.equal(run.code, 1, run.stderr);
    // Without the link the quote is in two other events and stays ambiguous.
    assert.equal(run.json.findings.verified.length, 1, JSON.stringify(run.json.findings.unverified));
    assert.equal(run.json.findings.verified[0].evidence[0].found_in_output, "E000002");
    // The link is internal: nothing about it is sent.
    assert.doesNotMatch(JSON.stringify(run.requests[0].messages), /call_7|callId/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a skipped cut measures nothing when the whole session was never reviewed", { timeout: 20_000 }, async () => {
  // A budget larger than the session: the cut is skipped, not sent.
  const run = await audit([{ findings: [], completion: 50 }], [FIXTURE, "--compare", "--compare-budgets", "100000"]);
  assert.equal(run.code, 2);
  assert.equal(run.requests.length, 5);
  const cut = run.json.comparison[0];
  assert.ok(cut.skipped);
  assert.equal(cut.kept, null);
  assert.equal(cut.lost, null);
  assert.equal(cut.extra, null);
  assert.match(run.markdown, /\| 100,000 \| skipped \| – \| – \| – \| – \|/);
  const { app } = renderPage(run.html);
  assert.doesNotMatch(app.textContent, /Every quote was found in the place cited/);
});
