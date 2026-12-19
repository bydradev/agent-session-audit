// The reasoning effort is shown wherever the model is: the request preview,
// the terminal summary, the Markdown and HTML reports and audit.json. Its
// label is "high (default)" for the default and the level alone otherwise.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, parseArgs } from "../src/cli.mjs";
import { DEFAULT_EFFORT, effortLabel } from "../src/subq.mjs";
import { renderPage, select } from "./page-dom.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const KEY_ENV = { SUBQ_API_KEY: "test-key" };

function sink({ tty = false } = {}) {
  let text = "";
  return { isTTY: tty, write: (chunk) => (text += chunk), get text() { return text; } };
}

function scripted(...answers) {
  const queue = [...answers];
  const asked = [];
  const ask = async (question) => {
    asked.push(question);
    return queue.shift() ?? "";
  };
  return { ask, asked };
}

// A local stand-in for Savant: every call reviews and finds nothing.
async function fakeSubq() {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      const id = `resp_${requests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, choices: [{ delta: { content: JSON.stringify({ findings: [] }) } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 100, completion_tokens: 6000, total_tokens: 6100 } })}\n\n`);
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

function headerFacts(html) {
  const { app } = renderPage(html);
  const mast = select(app, "header", "mast")[0];
  const terms = select(mast, "dt").map((element) => element.textContent);
  const values = select(mast, "dd").map((element) => element.textContent);
  return Object.fromEntries(terms.map((term, index) => [term, values[index]]));
}

test("the effort label: high is the default; other levels are shown alone", () => {
  assert.equal(DEFAULT_EFFORT, "high");
  assert.equal(parseArgs([FIXTURE]).effort, "high");
  assert.equal(effortLabel("high"), "high (default)");
  assert.equal(effortLabel("max"), "max");
  assert.equal(effortLabel("low"), "low");
});

for (const [args, level, label] of [
  [[], "high", "high (default)"],
  [["--effort", "max"], "max", "max"],
]) {
  test(`effort ${label}: in the request, the summary, audit.json, the Markdown and the HTML report`, { timeout: 20_000 }, async () => {
    const out = mkdtempSync(join(tmpdir(), "audit-effort-"));
    const subq = await fakeSubq();
    try {
      const stdout = sink();
      const stderr = sink();
      const code = await main([FIXTURE, ...args, "--yes", "--base-url", subq.baseUrl, "--out", out, `--html=${join(out, "audit.html")}`], {
        stdout,
        stderr,
        env: KEY_ENV,
      });
      assert.equal(code, 0, stderr.text);
      assert.equal(subq.requests.length, 1);
      assert.equal(subq.requests[0].reasoning_effort, level);
      // The summary: on its own line with Time and Cost.
      assert.match(stdout.text, /  Time     .*\n  Cost     \$0\.00\n/);
      assert.ok(stdout.text.includes(`  Cost     $0.00\n  Effort   ${label}\n`), stdout.text);
      const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
      assert.equal(json.effort, level);
      assert.equal(Object.keys(json).indexOf("effort"), Object.keys(json).indexOf("model") + 1);
      const markdown = readFileSync(join(out, "audit.md"), "utf8");
      assert.match(markdown, /\| Model \| `[^`]+` at [^|]+\|\n\| Effort \| ([^|]+) \|\n/);
      assert.equal(markdown.match(/\| Effort \| ([^|]+) \|/)[1], label);
      const facts = headerFacts(readFileSync(join(out, "audit.html"), "utf8"));
      assert.equal(facts.Effort, label);
      // Next to the model in the header.
      const terms = Object.keys(facts);
      assert.equal(terms.indexOf("Effort"), terms.indexOf("Model") + 1);
    } finally {
      subq.close();
      rmSync(out, { recursive: true, force: true });
    }
  });
}

test("the request preview shows the effort", async () => {
  for (const [args, line] of [
    [[], "  Effort: high (default)\n"],
    [["--effort", "high"], "  Effort: high (default)\n"],
    [["--effort", "max"], "  Effort: max\n"],
    [["--effort", "low"], "  Effort: low\n"],
  ]) {
    const { ask } = scripted("n");
    const stdout = sink();
    const code = await main([FIXTURE, ...args, "--base-url", "http://127.0.0.1:1/v1"], { isTTY: true, ask, stdout, stderr: sink(), env: KEY_ENV });
    assert.equal(code, 0);
    assert.ok(stdout.text.includes(line), `${args.join(" ")}: ${stdout.text}`);
    assert.match(stdout.text, /Events: .*\n  Effort: .*\n  Requests: /);
  }
});

test("an older audit.json without an effort renders without the Effort fact", async () => {
  const { buildHtml } = await import("../src/html.mjs");
  const facts = headerFacts(buildHtml({ report: { model: "subq-savant-1.4" } }));
  assert.equal(facts.Model, "subq-savant-1.4");
  assert.equal("Effort" in facts, false);
});

test("--effort max given at the start carries into the guided start's request", { timeout: 20_000 }, async () => {
  const subq = await fakeSubq();
  const home = mkdtempSync(join(tmpdir(), "audit-effort-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-work-proj");
  mkdirSync(project, { recursive: true });
  const lines = [
    { type: "session", version: 3, id: "s", timestamp: "2026-03-01T10:00:00Z", cwd: "/Users/you/work/none" },
    { type: "message", timestamp: "2026-03-01T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "fix it" }] } },
    { type: "message", timestamp: "2026-03-01T10:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  ];
  writeFileSync(join(project, "2026-03-01T10-00-00-000Z_s.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  try {
    // Own session, OMP yes, Claude Code and Codex no, session 1, repository
    // none, then y at Continue?.
    const { ask, asked } = scripted("2", "y", "n", "n", "1", "none", "y");
    const stdout = sink();
    const code = await main(["--effort", "max", "--base-url", subq.baseUrl, "--format", "none"], {
      isTTY: true,
      ask,
      homeDir: home,
      stdout,
      stderr: sink(),
      env: KEY_ENV,
    });
    assert.equal(code, 0, stdout.text);
    assert.ok(asked.some((question) => /^Continue\?/.test(question)), asked.join("\n"));
    assert.match(stdout.text, /  Effort: max\n/);
    assert.match(stdout.text, /  Effort   max\n/);
    assert.equal(subq.requests.length, 1);
    assert.equal(subq.requests[0].reasoning_effort, "max");
  } finally {
    subq.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the HTML page's inline effort rule is in step with DEFAULT_EFFORT", () => {
  const template = readFileSync(new URL("../src/report-template.html", import.meta.url), "utf8");
  assert.ok(template.includes(`D.effort === ${JSON.stringify(DEFAULT_EFFORT)} ? ${JSON.stringify(effortLabel(DEFAULT_EFFORT))}`));
});

test("runAudit called without an effort records and shows the default", { timeout: 20_000 }, async () => {
  const { runAudit } = await import("../src/audit.mjs");
  const { createPrompter } = await import("../src/interactive.mjs");
  // Shown in the preview (declined at "Continue?", so nothing is sent).
  const stdout = sink();
  const { ask } = scripted("n");
  const prompter = createPrompter({ isTTY: true, ask, stdout });
  await runAudit({ sessions: [FIXTURE], baseUrl: "http://127.0.0.1:1/v1" }, { stdout, stderr: sink(), env: KEY_ENV, prompter });
  assert.ok(stdout.text.includes("  Effort: high (default)\n"), stdout.text);
  // Sent and recorded: a full run with no effort in its options.
  const subq = await fakeSubq();
  const out = mkdtempSync(join(tmpdir(), "audit-effort-api-"));
  try {
    const options = parseArgs([FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--yes"]);
    delete options.effort;
    await runAudit(options, { stdout: sink(), stderr: sink(), env: KEY_ENV });
    assert.equal(subq.requests[0].reasoning_effort, DEFAULT_EFFORT);
    assert.equal(JSON.parse(readFileSync(join(out, "audit.json"), "utf8")).effort, DEFAULT_EFFORT);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});
