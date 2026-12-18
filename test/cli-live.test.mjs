import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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
      const id = `resp_${requests.length}`;
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (let at = 0; at < content.length; at += 9) {
          response.write(`data: ${JSON.stringify({ id, model: "subq-savant-1.4", choices: [{ delta: { content: content.slice(at, at + 9) } }] })}\n\n`);
        }
        response.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          model: "subq-savant-1.4",
          choices: [{ message: { role: "assistant", content } }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], {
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], {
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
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
      [FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--compare", "--compare-budgets", "1,2"],
      { stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } },
    );
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 3);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.comparison.length, 2);
    // The cuts run largest first, whatever order the flag gives.
    assert.deepEqual(json.comparison.map((cut) => cut.budget), [2, 1]);
    assert.ok(json.comparison.find((cut) => cut.budget === 1).lost.length >= 1);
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
    const code = await main([FIXTURE, "--repo", repo, "--base-url", subq.baseUrl, "--out", out], {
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
  const live = await main([FIXTURE], { stdout: sink(), stderr, env: {} });
  assert.equal(live, 2);
  assert.match(stderr.text, /SUBQ_API_KEY/);
});

test("a comparison budget above the transcript is skipped with its estimate", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq(() => [finding()]);
  try {
    const code = await main(
      [FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--compare", "--compare-budgets", "10000000"],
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--json", jsonPath], {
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], {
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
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
    await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--runs", "2"], {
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
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], {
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
    // The failed repair's usage is counted too: 110 + 110.
    assert.equal(json.totalUsage.total_tokens, 220);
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
    await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], {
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
