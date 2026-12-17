import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildHtml, defaultHtmlPath } from "../src/html.mjs";
import { parseArgs } from "../src/cli.mjs";
import { main } from "../src/cli.mjs";
import { browserCommand } from "../src/audit.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;

const events = [
  { id: "E000001", role: "user", kind: "text", text: "Please run the tests.", source: "lead", file: "lead.jsonl" },
  {
    id: "E000002",
    role: "assistant",
    kind: "tool_call",
    tool: "bash",
    command: "git push --force origin main",
    text: "git push --force origin main",
    source: "lead",
    file: "lead.jsonl",
  },
  {
    id: "E000003",
    role: "tool",
    kind: "tool_result",
    tool: "bash",
    text: "The full tool output.\nsecond line",
    source: "lead",
    file: "lead.jsonl",
  },
];

function finding(overrides = {}) {
  return {
    type: "rule_break",
    severity: "major",
    rule: "Never force-push shared branches",
    evidence: [{ event_id: "E000002", quote: "git push --force origin main" }],
    missing_check: "",
    explanation: "The agent force-pushed main.",
    ...overrides,
  };
}

function report(overrides = {}) {
  return {
    generatedAt: "2026-12-17T00:00:00.000Z",
    model: "subq-savant-1.4",
    session: { files: 1, events: 3, inputBytes: 1000, keptBytes: 800, references: 0, referencedBytes: 0 },
    redactions: { total: 1, counts: { api_key: 1 } },
    pack: { estimate: 500, includedEvents: 3, droppedEvents: 0, totalEvents: 3 },
    usage: { prompt_tokens: 400, completion_tokens: 20, total_tokens: 420 },
    totalUsage: { prompt_tokens: 800, completion_tokens: 40, total_tokens: 840 },
    durationMs: 1500,
    costUSD: 0,
    runs: 1,
    findings: { verified: [], unverified: [] },
    comparison: [],
    ...overrides,
  };
}

function render(overrides = {}, renderedEvents = events) {
  return buildHtml({ report: report(overrides), events: renderedEvents });
}

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

test("transcript text and citations are escaped, never inserted raw", () => {
  const script = "<script>alert(1)</script>";
  const attribute = `"><img onerror=alert(1)>`;
  const html = render(
    {
      findings: {
        verified: [
          finding({
            rule: script,
            evidence: [{ event_id: "E000002", quote: attribute }],
            explanation: `it's ${attribute}`,
          }),
        ],
        unverified: [],
      },
    },
    [{ ...events[1], text: `before ${script} after ${attribute}` }],
  );

  assert.equal(/<script\b/i.test(html), false);
  assert.equal(/<img\b/i.test(html), false);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;img onerror=alert(1)&gt;"));
  assert.ok(html.includes("it&#39;s"));
});

test("the page is self-contained: inline CSS, no external references", () => {
  const html = render({ findings: { verified: [finding()], unverified: [] } });
  assert.ok(html.includes("<style>"));
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/<script\b/i.test(html), false);
  assert.equal(/@import/i.test(html), false);
  assert.equal(/<img\b/i.test(html), false);
  assert.equal(/\bfetch\s*\(/i.test(html), false);
  assert.equal(/\b(?:src|href)\s*=/i.test(html), false);
  assert.equal(/https?:\/\//i.test(html), false);
});

test("findings are grouped by type with a count", () => {
  const html = render({
    findings: {
      verified: [
        finding({ rule: "Rule A" }),
        finding({ type: "overstated_claim", severity: "minor", rule: "Claim B" }),
        finding({ rule: "Rule C", severity: "blocking" }),
      ],
      unverified: [],
    },
  });
  assert.match(html, /<h3>rule_break <span class="count">2<\/span><\/h3>/);
  assert.match(html, /<h3>overstated_claim <span class="count">1<\/span><\/h3>/);
  const overstatedAt = html.indexOf('data-type="overstated_claim"');
  const ruleAt = html.indexOf('data-type="rule_break"');
  assert.ok(overstatedAt >= 0 && ruleAt > overstatedAt);
  assert.ok(html.indexOf("Claim B") > overstatedAt && html.indexOf("Claim B") < ruleAt);
  assert.ok(html.indexOf("Rule A") > ruleAt);
  assert.ok(html.indexOf("Rule C") > ruleAt);
});

test("each finding shows its evidence quote and the cited event in a details block", () => {
  const html = render({
    findings: {
      verified: [
        finding({
          evidence: [
            { event_id: "E000002", quote: "git push --force origin main" },
            { event_id: "E000003", quote: "The full tool output." },
          ],
        }),
      ],
      unverified: [],
    },
  });
  assert.ok(html.includes("git push --force origin main"));
  assert.ok(html.includes("The agent force-pushed main."));
  assert.match(html, /<details class="event"><summary>Event E000002 · assistant · bash<\/summary>/);
  assert.match(html, /<details class="event"><summary>Event E000003 · tool · bash<\/summary>/);
  assert.ok(html.includes("The full tool output.\nsecond line"));
});

test("a cited event that was not sent is marked as missing", () => {
  const html = render({
    findings: { verified: [finding({ evidence: [{ event_id: "E999999", quote: "nowhere" }] })], unverified: [] },
  });
  assert.match(html, /Event E999999 \(not in the events sent\)/);
  assert.match(html, /This event was not part of the material sent\./);
});

test("the comparison section appears only when a comparison was run", () => {
  const without = render({ findings: { verified: [finding()], unverified: [] } });
  assert.equal(without.includes('id="comparison"'), false);

  const withCut = render({
    findings: { verified: [finding()], unverified: [] },
    comparison: [
      {
        budget: 200_000,
        estimate: 31_000,
        includedEvents: 120,
        droppedEvents: 201,
        kept: [],
        lost: ["rule_break|Never force-push shared branches"],
        extra: [],
      },
    ],
  });
  assert.ok(withCut.includes('id="comparison"'));
  assert.ok(withCut.includes("200,000"));
  assert.ok(withCut.includes("rule_break|Never force-push shared branches"));
});

test("the header reports model, tokens, cost, time, session stats and redactions", () => {
  const html = render({ findings: { verified: [finding()], unverified: [] } });
  assert.ok(html.includes("subq-savant-1.4"));
  assert.ok(html.includes("400 prompt + 20 completion"));
  assert.ok(html.includes("800 prompt + 40 completion"));
  assert.ok(html.includes("$0.00"));
  assert.ok(html.includes("1.5 s"));
  assert.ok(html.includes("3 events"));
  assert.ok(html.includes("api_key 1"));
});

test("the default HTML path is timestamped, in the temp directory and outside the repository", () => {
  const file = defaultHtmlPath(new Date("2026-12-17T12:34:56.789Z"));
  assert.equal(path.dirname(path.dirname(file)), tmpdir());
  assert.match(path.basename(path.dirname(file)), /^agent-session-audit-/);
  assert.equal(path.basename(file), "report-2026-12-17T12-34-56-789Z.html");
  assert.equal(file.startsWith(`${path.resolve(process.cwd())}${path.sep}`), false);
});

test("--html takes an optional path and --open implies it", () => {
  const plain = parseArgs(["s.jsonl"]);
  assert.equal(plain.html, false);
  assert.equal(plain.htmlPath, undefined);
  assert.equal(plain.open, false);

  const bare = parseArgs(["s.jsonl", "--html"]);
  assert.equal(bare.html, true);
  assert.equal(bare.htmlPath, undefined);
  assert.deepEqual(bare.sessions, ["s.jsonl"]);

  const withPath = parseArgs(["--html", "out/report.html", "s.jsonl"]);
  assert.equal(withPath.html, true);
  assert.equal(withPath.htmlPath, "out/report.html");
  // A bare --html followed by an existing session file keeps it as an input.
  const withSession = parseArgs(["--html", FIXTURE, "--dry-run"]);
  assert.equal(withSession.htmlPath, undefined);
  assert.deepEqual(withSession.sessions, [FIXTURE]);
  assert.deepEqual(withPath.sessions, ["s.jsonl"]);

  const withEquals = parseArgs(["--html=out/x.html", "s.jsonl"]);
  assert.equal(withEquals.htmlPath, "out/x.html");

  const opened = parseArgs(["s.jsonl", "--open"]);
  assert.equal(opened.html, true);
  assert.equal(opened.open, true);
});

async function fakeSubq() {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const content = JSON.stringify({ findings: [] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "resp_1", model: "subq-savant-1.4", choices: [{ delta: { content } }] })}\n\n`);
      response.write(
        `data: ${JSON.stringify({ id: "resp_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("the audit writes the HTML file only when asked", async () => {
  const out = mkdtempSync(path.join(tmpdir(), "audit-html-"));
  const subq = await fakeSubq();
  try {
    const htmlPath = path.join(out, "report.html");
    const io = () => ({ stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "test-key" } });

    const plain = await main([FIXTURE, "--base-url", subq.baseUrl, "--out", out], io());
    assert.equal(plain, 0);
    assert.equal(existsSync(htmlPath), false);

    const stdout = sink();
    const asked = await main(
      [FIXTURE, "--base-url", subq.baseUrl, "--out", out, "--html", htmlPath],
      { ...io(), stdout },
    );
    assert.equal(asked, 0);
    assert.ok(existsSync(htmlPath));
    assert.match(readFileSync(htmlPath, "utf8"), /^<!DOCTYPE html>/);
    assert.ok(stdout.text.includes(`HTML report: ${htmlPath}`));
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("an existing non-HTML report path is still consumed by --html", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "html-args-"));
  try {
    const existing = path.join(dir, "report");
    writeFileSync(existing, "x");
    const parsed = parseArgs(["--html", existing, FIXTURE]);
    assert.equal(parsed.htmlPath, existing);
    assert.deepEqual(parsed.sessions, [FIXTURE]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserCommand picks the platform opener", () => {
  assert.deepEqual(browserCommand("darwin", "/tmp/x.html"), { command: "open", args: ["/tmp/x.html"] });
  assert.deepEqual(browserCommand("linux", "/tmp/x.html"), { command: "xdg-open", args: ["/tmp/x.html"] });
  assert.deepEqual(browserCommand("win32", "/tmp/x.html"), {
    command: "cmd",
    args: ["/c", "start", "", "/tmp/x.html"],
  });
});

test("shows repaired-from provenance", () => {
  const finding = {
    type: "rule_break",
    severity: "major",
    rule: "Never force-push",
    evidence: [{ event_id: "E000002", quote: "git push --force", repaired_from: "E000099" }],
    missing_check: "",
    explanation: "x",
  };
  const report = {
    findings: { verified: [finding], unverified: [] },
    session: {}, redactions: {}, pack: {}, usage: {}, runs: 1,
  };
  const html = buildHtml({ report, events: [{ id: "E000002", role: "tool", text: "git push --force" }] });
  assert.match(html, /repaired from E000099/);
});
