import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { buildEvents } from "../src/events.mjs";
import { parseTranscriptFile } from "../src/transcripts/index.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

async function fakeSubq(findingsFor) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const payload = findingsFor(requests.length, body);
      const content = JSON.stringify(Array.isArray(payload) ? { findings: payload } : payload);
      // A reviewed answer with no findings has 1,000 or more completion tokens;
      // fewer would count as an answer given at once and be asked again.
      const completion = Array.isArray(payload) && payload.length === 0 ? 1500 : 10;
      const usage = { prompt_tokens: 100, completion_tokens: completion, total_tokens: 100 + completion };
      const id = `resp_${requests.length}`;
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (let at = 0; at < content.length; at += 9) {
          response.write(`data: ${JSON.stringify({ id, model: "subq-savant-1.4", choices: [{ delta: { content: content.slice(at, at + 9) } }] })}\n\n`);
        }
        response.write(`data: ${JSON.stringify({ id, choices: [], usage })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          model: "subq-savant-1.4",
          choices: [{ message: { role: "assistant", content } }],
          usage,
        }),
      );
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

const { events } = buildEvents([
  { path: FIXTURE, source: "lead", records: parseTranscriptFile(FIXTURE).records },
]);
const first = events[0];
const quote = first.text.slice(0, Math.min(40, first.text.length));

function finding(overrides = {}) {
  return {
    type: "rule_break",
    severity: "major",
    rule: "Do not skip the check",
    evidence: [{ event_id: first.id, quote }],
    missing_check: "",
    explanation: "The event shows it.",
    ...overrides,
  };
}

test("a live audit writes a Markdown and JSON report and exits 1 on findings", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout,
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1, stdout.text);
    assert.equal(subq.requests.length, 1);
    assert.equal(subq.requests[0].response_format.json_schema.strict, true);
    assert.match(stdout.text, /1 rule_break/);
    assert.match(stdout.text, /Report:/);
    assert.ok(existsSync(join(out, "audit.md")));
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.findings.verified.length, 1);
    assert.equal(json.findings.unverified.length, 0);
    assert.equal(json.usage.total_tokens, 110);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a finding with invented evidence is unverified and exits 0", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding({ evidence: [{ event_id: "E999999", quote: "nowhere" }] })]);
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 0);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.findings.verified.length, 0);
    assert.equal(json.findings.unverified.length, 1);
    assert.match(json.findings.unverified[0].reasons[0], /does not exist/);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("--runs repeats each arm and merges the findings", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 2);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.runs, 2);
    assert.equal(json.findings.verified.length, 1);
    assert.equal(json.findings.verified[0].run_count, 2);
    assert.equal(json.totalUsage.prompt_tokens, 200);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("comparison mode calls once per budget and reports the lost findings", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const code = await main(
      [FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--compare", "--compare-budgets", "1,2"],
      { stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } },
    );
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 3);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.comparison.length, 2);
    // The cuts run largest first, whatever order the flag gives.
    assert.deepEqual(json.comparison.map((cut) => cut.budget), [2, 1]);
    const smallest = json.comparison.find((cut) => cut.budget === 1);
    assert.ok(smallest.lost.length >= 1);
    assert.equal(json.calls, 3);
    // A 1-token cut keeps no event, so it stops where the first event starts.
    assert.equal(smallest.includedEvents, 0);
    assert.ok(smallest.endOffset > 0);
    assert.ok(smallest.endOffset < json.pack.estimate);
    assert.deepEqual(smallest.extraFindings, []);
    // Three calls at 100 prompt + 10 completion each.
    assert.deepEqual(
      { prompt: json.totalUsage.prompt_tokens, completion: json.totalUsage.completion_tokens },
      { prompt: 300, completion: 30 },
    );
    assert.equal(json.usage.prompt_tokens, 100);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a cut run's extra findings are reported in full, with the cut's end offset", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const extra = finding({ type: "skipped_check", rule: "Run the typecheck", missing_check: "npm run typecheck-everything" });
  // The full run reports one finding; the cut reports another as well.
  const subq = await fakeSubq((count) => (count === 1 ? [finding()] : [finding(), extra]));
  try {
    const budget = Math.ceil((Buffer.byteLength(first.text, "utf8") * 5) / 16);
    const code = await main(
      [FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--compare", "--compare-budgets", String(budget)],
      { stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } },
    );
    assert.equal(code, 1);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    const cut = json.comparison[0];
    assert.equal(cut.includedEvents, 1);
    assert.deepEqual(cut.kept, [json.findings.verified[0].key]);
    assert.equal(cut.extraFindings.length, 1);
    assert.equal(cut.extraFindings[0].rule, "Run the typecheck");
    assert.deepEqual(cut.extra, [cut.extraFindings[0].key]);
    // The cut ends where the second event starts in the full request.
    assert.ok(cut.endOffset > json.events[first.id].offset);
    assert.equal(json.calls, 2);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a run over the context limit stops and offers both narrowings", async () => {
  const stderr = sink();
  const code = await main([FIXTURE, "--max-context", "100", "--dry-run"], {
    stdout: sink(),
    stderr,
    env: {},
  });
  assert.equal(code, 2);
  assert.match(stderr.text, /--window <base>\.\.<head>/);
  assert.match(stderr.text, /--lead-only/);
});

test("repository rules are redacted before they are packed", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const repo = mkdtempSync(join(tmpdir(), "audit-repo-"));
  const subq = await fakeSubq(() => [finding()]);
  const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
  try {
    execFileSync("git", ["-C", repo, "init", "-q"]);
    writeFileSync(join(repo, "AGENTS.md"), `Never share ${secret} with anyone.\n`);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "init"]);
    const code = await main([FIXTURE, "--repo", repo, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    const sent = JSON.stringify(subq.requests[0]);
    assert.equal(sent.includes(secret), false);
    assert.match(sent, /REDACTED:api_key/);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.ok(json.redactions.counts.api_key >= 1);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a live run without a key is an error, not a silent skip", async () => {
  const code = await main([FIXTURE, "--dry-run"], { stdout: sink(), stderr: sink(), env: {} });
  assert.equal(code, 0);
  const stderr = sink();
  const live = await main([FIXTURE, "--yes"], { stdout: sink(), stderr, env: {} });
  assert.equal(live, 2);
  assert.match(stderr.text, /SUBQ_API_KEY/);
});

test("a comparison budget above the transcript is skipped with its estimate", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const code = await main(
      [FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--compare", "--compare-budgets", "10000000"],
      { stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } },
    );
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 1);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.comparison.length, 1);
    assert.ok(json.comparison[0].skipped);
    assert.ok(json.comparison[0].estimate > 0);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("--json into a missing directory is created", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const jsonPath = join(out, "nested", "deep", "audit.json");
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--json", jsonPath], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    assert.ok(existsSync(jsonPath));
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("--base without --repo is rejected", async () => {
  const stderr = sink();
  const code = await main([FIXTURE, "--base", "main", "--dry-run"], { stdout: sink(), stderr, env: {} });
  assert.equal(code, 2);
  assert.match(stderr.text, /need --repo/);
});

test("--verbose prints each packed section's estimate", async () => {
  const stdout = sink();
  const code = await main([FIXTURE, "--dry-run", "--verbose"], { stdout, stderr: sink(), env: {} });
  assert.equal(code, 0);
  assert.match(stdout.text, /sessionEvents: [\d,]+ estimated tokens/);
});

test("one repair call fixes an ambiguous quote", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const words = new Map();
  for (const event of events) {
    for (const word of new Set(event.text.split(/\s+/))) {
      if (word.length >= 3) words.set(word, (words.get(word) ?? 0) + 1);
    }
  }
  const [word] = [...words]
    .filter(([, count]) => count >= 2 && count < events.length)
    .sort((a, b) => b[1] - a[1])[0];
  const candidates = events.filter((event) => event.text.includes(word));
  const cited = events.find((event) => !event.text.includes(word));
  assert.ok(candidates.length >= 2 && cited, "fixture has an ambiguous word");
  const longer = candidates[0].text.replace(/\s+/g, " ").trim().slice(0, 80);

  const ambiguous = finding({ evidence: [{ event_id: cited.id, quote: word }] });
  const subq = await fakeSubq((count, body) => {
    if (count === 1) return [ambiguous];
    assert.match(JSON.stringify(body.response_format), /repairs/);
    return { repairs: [{ finding_index: 0, event_id: candidates[0].id, quote: longer }] };
  });
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 2);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.findings.verified.length, 1);
    assert.equal(json.findings.verified[0].evidence[0].event_id, candidates[0].id);
    assert.equal(json.findings.verified[0].evidence[0].repaired_from, cited.id);
    assert.equal(json.totalUsage.total_tokens, 220);
    // The audit call and the repair call.
    assert.equal(json.calls, 2);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a repair skipped because its prompt is too large is shown as skipped with the reason, not done", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const words = new Map();
  for (const event of events) {
    for (const word of new Set(event.text.split(/\s+/))) {
      if (word.length >= 3) words.set(word, (words.get(word) ?? 0) + 1);
    }
  }
  const [word] = [...words].filter(([, count]) => count >= 2 && count < events.length).sort((a, b) => b[1] - a[1])[0];
  const cited = events.find((event) => !event.text.includes(word));
  // The repair prompt repeats the finding's explanation; a long one makes the
  // repair prompt larger than the context while the audit request fits.
  const ambiguous = finding({ evidence: [{ event_id: cited.id, quote: word }], explanation: "x".repeat(400_000) });
  const subq = await fakeSubq(() => [ambiguous]);
  const progress = [];
  try {
    await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--max-context", "70000"], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
      onProgress: (event) => progress.push(event),
    });
    assert.equal(subq.requests.length, 1, "no repair call");
    const repair = progress.filter((event) => event.kind === "repair");
    assert.deepEqual(repair.map((event) => event.phase), ["start", "skip"]);
    assert.match(repair[1].reason, /repair prompt is [\d,]+ estimated tokens, over the 70,000 context limit/);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("merging keeps a finding that verified in only one of the runs", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const good = finding();
  const bad = finding({ evidence: [{ event_id: "E999999", quote: "nowhere" }] });
  const subq = await fakeSubq((count) => (count === 1 ? [good] : [bad]));
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    // Returned: 1 per run. Verified before merging: run 1 = 1, run 2 = 0.
    // Verified after merging: 1, kept from run 1.
    assert.equal(json.findings.verified.length, 1);
    assert.equal(json.findings.verified[0].run_count, 1);
    assert.equal(json.findings.unverified.length, 1);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("two verified findings with one rule but different events both survive the merge", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const words = new Map();
  for (const event of events) {
    for (const word of new Set(event.text.split(/\s+/))) {
      if (word.length >= 3) words.set(word, (words.get(word) ?? 0) + 1);
    }
  }
  const [word] = [...words].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1])[0];
  const holders = events.filter((event) => event.text.includes(word));
  const subq = await fakeSubq((count) => [
    finding({ evidence: [{ event_id: holders[count - 1].id, quote: word }] }),
  ]);
  try {
    await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    // Returned: 1 per run, verified before merging: 1 per run. After merging:
    // two entries, because their evidence event ids differ.
    assert.equal(json.findings.verified.length, 2);
    assert.deepEqual(
      json.findings.verified.map((finding) => finding.evidence[0].event_id).sort(),
      [holders[0].id, holders[1].id].sort(),
    );
    assert.deepEqual(json.findings.verified.map((finding) => finding.run_count), [1, 1]);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a failed repair keeps the audit and its unverified findings", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const words = new Map();
  for (const event of events) {
    for (const word of new Set(event.text.split(/\s+/))) {
      if (word.length >= 3) words.set(word, (words.get(word) ?? 0) + 1);
    }
  }
  const [word] = [...words].filter(([, count]) => count >= 2 && count < events.length).sort((a, b) => b[1] - a[1])[0];
  const cited = events.find((event) => !event.text.includes(word));
  const ambiguous = finding({ evidence: [{ event_id: cited.id, quote: word }] });
  const subq = await fakeSubq((count) => (count === 1 ? [ambiguous] : "not json"));
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 0);
    assert.equal(subq.requests.length, 2);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.findings.verified.length, 0);
    assert.equal(json.findings.unverified.length, 1);
    assert.ok(json.findings.unverified[0].reasons.some((reason) => /repair call failed/.test(reason)));
    // The read records its own failed repair call, and the table says so.
    assert.equal(json.reads[0].repairCalls, 1);
    assert.equal(json.reads[0].repairFailed, 1);
    assert.equal(json.reads[0].repairSkipped, 0);
    assert.match(readFileSync(join(out, "audit.md"), "utf8"), /\| 1 \(1 failed\) \|/);
    // The failed repair's usage is counted too: 110 + 110.
    assert.equal(json.totalUsage.total_tokens, 220);
    assert.equal(json.calls, 2);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("a repair that changes nothing leaves the finding unverified", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const words = new Map();
  for (const event of events) {
    for (const word of new Set(event.text.split(/\s+/))) {
      if (word.length >= 3) words.set(word, (words.get(word) ?? 0) + 1);
    }
  }
  const [word] = [...words].filter(([, count]) => count >= 2 && count < events.length).sort((a, b) => b[1] - a[1])[0];
  const cited = events.find((event) => !event.text.includes(word));
  const ambiguous = finding({ evidence: [{ event_id: cited.id, quote: word }] });
  const subq = await fakeSubq((count) =>
    count === 1 ? [ambiguous] : { repairs: [{ finding_index: 0, event_id: cited.id, quote: word }] },
  );
  try {
    await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.findings.verified.length, 0);
    assert.equal(json.findings.unverified.length, 1);
    assert.equal(json.findings.unverified[0].evidence[0].repaired_from, undefined);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("--window narrowing keeps the session bytes adding up and names the range", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-window-"));
  const subq = await fakeSubq(() => []);
  try {
    const repo = join(dir, "repo");
    const git = (args, date) =>
      execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
      }).trim();
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(["add", "."], "2026-12-01T10:00:00Z");
    git(["commit", "-q", "-m", "base"], "2026-12-01T10:00:00Z");
    writeFileSync(join(repo, "a.txt"), "two\n");
    git(["commit", "-q", "-am", "head"], "2026-12-01T12:00:00Z");
    const base = git(["rev-parse", "HEAD~1"]);
    const head = git(["rev-parse", "HEAD"]);
    const output = "y".repeat(400);
    const message = (id, time, role, text) => ({ type: "message", id, timestamp: time, message: { role, ...(role === "toolResult" ? { toolName: "bash" } : {}), content: [{ type: "text", text }] } });
    const records = [
      { type: "session", version: 3, id: "s-window", timestamp: "2026-12-01T09:00:00.000Z" },
      message("m1", "2026-12-01T09:00:00.000Z", "toolResult", output),
      message("m2", "2026-12-01T09:30:00.000Z", "user", "before the window"),
      message("m3", "2026-12-01T11:00:00.000Z", "toolResult", output),
      message("m4", "2026-12-01T11:30:00.000Z", "assistant", "inside the window"),
    ];
    const session = join(dir, "session.jsonl");
    writeFileSync(session, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    const out = join(dir, "out");
    const code = await main(
      [session, "--repo", repo, "--window", `${base}..${head}`, "--yes", "--base-url", subq.baseUrl, "--out", out, "--format", "json"],
      { stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } },
    );
    assert.equal(code, 0);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    const s = json.session;
    const parts = ["bytesKept", "bytesStructure", "bytesToolDetails", "bytesProviderCopy", "bytesMetadata", "bytesReasoning", "bytesBinary", "bytesRepeated", "bytesNarrowed"];
    assert.equal(s.bytesTotal, Buffer.byteLength(readFileSync(session, "utf8"), "utf8"));
    assert.equal(parts.reduce((sum, key) => sum + s[key], 0), s.bytesTotal);
    assert.ok(s.bytesStructure >= 0);
    // m1 and m2 fall outside the window; m3's reference to m1 is restored.
    assert.equal(s.bytesNarrowed, 400 + Buffer.byteLength("before the window", "utf8"));
    assert.equal(s.bytesRepeated, 0);
    assert.equal(s.bytesKept, 400 + Buffer.byteLength("inside the window", "utf8"));
    assert.equal(json.narrowing.kind, "window");
    assert.equal(json.narrowing.range, `${base}..${head}`);
    assert.equal(json.narrowing.restoredReferences, 1);
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source.files counts the transcript files read, not a skipped storage file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-files-"));
  const subq = await fakeSubq(() => []);
  try {
    const records = [
      { type: "session", version: 3, id: "sess-files", timestamp: "2026-12-01T09:00:00.000Z" },
      { type: "message", id: "m1", timestamp: "2026-12-01T09:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Hello." }] } },
    ];
    writeFileSync(join(dir, "2026-12-01T09-00-00_sess-files.jsonl"), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    // A child folder with a storage file that is not a transcript.
    mkdirSync(join(dir, "sess-files"));
    writeFileSync(join(dir, "sess-files", "changes.jsonl"), '{"type":"change","path":"x"}\n');
    const out = join(dir, "out");
    const code = await main([dir, "--yes", "--base-url", subq.baseUrl, "--out", out, "--format", "json"], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 0);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.skipped.length, 1);
    assert.equal(json.session.files, 1);
    assert.equal(json.source.files, 1);
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every report file is written readable by the owner only, even over an existing file", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-mode-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const html = join(out, "report.html");
    for (const name of ["audit.json", "audit.md", "report.html"]) {
      writeFileSync(join(out, name), "old", { mode: 0o644 });
      chmodSync(join(out, name), 0o644);
    }
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--format", "both", "--html", html], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    for (const name of ["audit.json", "audit.md", "report.html"]) {
      assert.equal(statSync(join(out, name)).mode & 0o777, 0o600, name);
    }
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});
