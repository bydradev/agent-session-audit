import assert from "node:assert/strict";
import { test } from "node:test";
import { main, parseArgs, USAGE } from "../src/cli.mjs";
import { AuditError } from "../src/errors.mjs";

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

test("parses defaults", () => {
  const options = parseArgs(["session.jsonl"]);
  assert.deepEqual(options.sessions, ["session.jsonl"]);
  assert.equal(options.model, "subq-savant-1.4");
  assert.equal(options.baseUrl, "https://api.subq.ai/v1");
  assert.equal(options.maxContext, 4_000_000);
  assert.equal(options.maxFindings, 50);
  assert.equal(options.timeoutSeconds, 1800);
  assert.equal(options.leadOnly, false);
  assert.equal(options.dryRun, false);
  assert.equal(options.compare, false);
  assert.deepEqual(options.compareBudgets, [1_000_000, 200_000]);
});

test("parses flags and a window", () => {
  const options = parseArgs([
    "--repo", "/tmp/repo",
    "--base", "abc123",
    "--head", "def456",
    "--lead-only",
    "--window", "abc123..def456",
    "--compare",
    "--max-findings", "7",
    "a.jsonl", "b.jsonl",
  ]);
  assert.equal(options.repo, "/tmp/repo");
  assert.deepEqual(options.window, { base: "abc123", head: "def456" });
  assert.equal(options.leadOnly, true);
  assert.equal(options.compare, true);
  assert.equal(options.maxFindings, 7);
  assert.deepEqual(options.sessions, ["a.jsonl", "b.jsonl"]);
});

test("rejects an unknown flag", () => {
  assert.throws(() => parseArgs(["--nope", "x"]), AuditError);
});

test("rejects a malformed window and non-positive numbers", () => {
  assert.throws(() => parseArgs(["--window", "abc", "x"]), /--window/);
  assert.throws(() => parseArgs(["--window", "a..b", "x"]), /--window needs --repo/);
  assert.throws(() => parseArgs(["--max-context", "0", "x"]), /--max-context/);
  assert.throws(() => parseArgs(["--timeout", "nope", "x"]), /--timeout/);
});

test("rejects an unknown effort", () => {
  assert.throws(() => parseArgs(["--effort", "medium", "x"]), /--effort/);
});

test("--help prints usage and exits 0", async () => {
  const stdout = sink();
  const code = await main(["--help"], { stdout, stderr: sink() });
  assert.equal(code, 0);
  assert.equal(stdout.text, USAGE);
});

test("no sessions is an error", async () => {
  const stderr = sink();
  const code = await main(["--dry-run"], { stdout: sink(), stderr });
  assert.equal(code, 2);
  assert.match(stderr.text, /no session files/);
});
