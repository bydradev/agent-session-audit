// Consent without a terminal: a real session is sent only with --yes, a dry
// run and the invented demo need none, and --search never picks a session.
// Every test runs against a local fake server and counts its requests.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, NO_TERMINAL } from "../src/cli.mjs";
import { NO_TERMINAL_CONSENT, runAudit } from "../src/audit.mjs";
import { AuditError } from "../src/errors.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const KEY_ENV = { SUBQ_API_KEY: "test-key" };

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

// Answers every request with no findings and enough output tokens to count
// as reviewed.
async function fakeSubq() {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "r", model: "subq-savant-1.4", choices: [{ delta: { content: JSON.stringify({ findings: [] }) } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "r", choices: [], usage: { prompt_tokens: 100, completion_tokens: 9_000, total_tokens: 9_100 } })}\n\n`);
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

function ompTranscript(cwd) {
  return [
    JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp: "2026-01-01T00:00:00Z", cwd }),
    JSON.stringify({ type: "message", timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: [{ type: "text", text: "invented prompt" }] } }),
    JSON.stringify({ type: "message", timestamp: "2026-01-01T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "invented answer" }] } }),
  ].join("\n") + "\n";
}

// A fake home with two OMP sessions; the newer has one subagent file.
function sessionsHome() {
  const home = mkdtempSync(join(tmpdir(), "consent-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-work-proj");
  mkdirSync(join(project, "2026-01-02T00-00-00-000Z_new"), { recursive: true });
  writeFileSync(join(project, "2026-01-01T00-00-00-000Z_old.jsonl"), ompTranscript("/work/proj"));
  writeFileSync(join(project, "2026-01-02T00-00-00-000Z_new.jsonl"), ompTranscript("/work/proj"));
  writeFileSync(join(project, "2026-01-02T00-00-00-000Z_new", "child.jsonl"), ompTranscript("/work/proj"));
  const older = new Date("2026-01-01T00:00:00Z");
  const newer = new Date("2026-01-02T00:00:00Z");
  utimesSync(join(project, "2026-01-01T00-00-00-000Z_old.jsonl"), older, older);
  utimesSync(join(project, "2026-01-02T00-00-00-000Z_new.jsonl"), newer, newer);
  return home;
}

test("a real session without a terminal and without --yes sends nothing and exits 2", async () => {
  const subq = await fakeSubq();
  const out = mkdtempSync(join(tmpdir(), "consent-out-"));
  try {
    const stdout = sink();
    const stderr = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], { stdout, stderr, env: KEY_ENV });
    assert.equal(code, 2);
    assert.equal(subq.requests.length, 0);
    assert.equal(stderr.text, `agent-session-audit: ${NO_TERMINAL_CONSENT}\n`);
    assert.match(stderr.text, /nothing was sent/);
    assert.match(stderr.text, /Re-run with --yes/);
    assert.match(stderr.text, /--dry-run to see what would be sent/);
    // It stops before anything is written.
    assert.deepEqual(readdirSync(out), []);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("the missing --yes is reported before a missing key, so the advice is the one that unblocks", async () => {
  const stderr = sink();
  const code = await main([FIXTURE], { stdout: sink(), stderr, env: {} });
  assert.equal(code, 2);
  assert.match(stderr.text, /Re-run with --yes/);
  assert.doesNotMatch(stderr.text, /SUBQ_API_KEY/);
});

test("--compare and --runs without --yes also send nothing", async () => {
  const subq = await fakeSubq();
  try {
    for (const extra of [["--compare"], ["--runs", "2"]]) {
      const stderr = sink();
      const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--format", "none", ...extra], { stdout: sink(), stderr, env: KEY_ENV });
      assert.equal(code, 2, extra.join(" "));
      assert.match(stderr.text, /Re-run with --yes/);
    }
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
  }
});

test("a real session without a terminal and with --yes is sent", async () => {
  const subq = await fakeSubq();
  try {
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--format", "none"], { stdout: sink(), stderr: sink(), env: KEY_ENV });
    assert.equal(code, 0);
    assert.equal(subq.requests.length, 1);
  } finally {
    subq.close();
  }
});

test("--dry-run without a terminal needs neither --yes nor a key, and sends nothing", async () => {
  const subq = await fakeSubq();
  try {
    const stdout = sink();
    const stderr = sink();
    const code = await main([FIXTURE, "--dry-run", "--base-url", subq.baseUrl], { stdout, stderr, env: {} });
    assert.equal(code, 0);
    assert.equal(subq.requests.length, 0);
    assert.equal(stderr.text, "");
  } finally {
    subq.close();
  }
});

test("the invented demo without a terminal runs without --yes", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "consent-demo-"));
  const subq = await fakeSubq();
  try {
    const stderr = sink();
    const code = await main(["--demo", "quick", "--base-url", subq.baseUrl, "--format", "none"], { stdout: sink(), stderr, env: KEY_ENV, tmpDir: root });
    assert.equal(code, 0, stderr.text);
    assert.equal(subq.requests.length, 1);
    assert.doesNotMatch(stderr.text, /Re-run with --yes/);
  } finally {
    subq.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runAudit refuses a real session with no prompter and no yes, before reading any file", async () => {
  await assert.rejects(
    runAudit({ sessions: ["/no/such/session.jsonl"], format: "none" }, { stdout: sink(), stderr: sink(), env: KEY_ENV, prompter: null }),
    (error) => error instanceof AuditError && error.exitCode === 2 && error.message === NO_TERMINAL_CONSENT,
  );
});

test("--search without a terminal lists the sessions and audits none, with or without --yes", async () => {
  const home = sessionsHome();
  const subq = await fakeSubq();
  try {
    for (const extra of [[], ["--yes"]]) {
      const stdout = sink();
      const stderr = sink();
      const code = await main(["--search", "omp", "--base-url", subq.baseUrl, "--format", "none", ...extra], { stdout, stderr, env: KEY_ENV, homeDir: home });
      assert.equal(code, 0, extra.join(" "));
      assert.equal(stderr.text, "");
      const text = stdout.text;
      assert.doesNotMatch(text, /Auditing the newest session/);
      // Both sessions, newest first, each with its lead file and subagent count.
      const newer = text.indexOf("~/.omp/agent/sessions/-work-proj/2026-01-02T00-00-00-000Z_new.jsonl  (+1 subagent file)");
      const older = text.indexOf("~/.omp/agent/sessions/-work-proj/2026-01-01T00-00-00-000Z_old.jsonl\n");
      assert.ok(newer > 0 && older > newer, text);
      assert.match(text, /\(\+1 subagent file\)\n      subagent files in ~\/\.omp\/agent\/sessions\/-work-proj\/2026-01-02T00-00-00-000Z_new\/\n/);
      assert.ok(!text.includes(home), "the home directory is shown as ~");
      assert.match(text, /Nothing audited: without a terminal a session is never picked for you/);
    }
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search without a terminal that finds nothing is still an error naming what to try", async () => {
  const home = mkdtempSync(join(tmpdir(), "consent-empty-"));
  try {
    const stderr = sink();
    const code = await main(["--search", "omp"], { stdout: sink(), stderr, env: KEY_ENV, homeDir: home });
    assert.equal(code, 2);
    assert.match(stderr.text, /no session files given/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the no-terminal hint for a bare run names --yes, --dry-run and that --search only lists", async () => {
  const stderr = sink();
  assert.equal(await main([], { stdout: sink(), stderr }), 2);
  assert.equal(stderr.text, NO_TERMINAL);
  assert.match(NO_TERMINAL, /session files with --yes/);
  assert.match(NO_TERMINAL, /--dry-run/);
  assert.match(NO_TERMINAL, /--search <cli,\.\.\.\|all>\nto list sessions/);
});

test("--demo refuses options that would add the person's own content, so its exemption cannot carry them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-pr-"));
  const subq = await fakeSubq();
  try {
    const prFile = join(dir, "pr.md");
    writeFileSync(prFile, "Private PR text\n\nprivate-marker-7c1\n");
    for (const extra of [["--pr-file", prFile], ["--pr-title", "Private title"], ["--pr-body", "private-marker-7c1"], ["--pr", "12"], ["--window", "a..b", "--repo", dir]]) {
      const stderr = sink();
      const code = await main(["--demo", "quick", ...extra, "--base-url", subq.baseUrl, "--format", "none"], { stdout: sink(), stderr, env: KEY_ENV, tmpDir: dir });
      assert.equal(code, 2, extra[0]);
      assert.match(stderr.text, new RegExp(`--demo audits only the invented demo session and its own repository; drop ${extra[0]}`));
    }
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
