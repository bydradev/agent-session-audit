import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { buildHtml, defaultHtmlPath, embedJson, reportTemplate, scriptHash } from "../src/html.mjs";
import { parseArgs } from "../src/cli.mjs";
import { main } from "../src/cli.mjs";
import { browserCommand } from "../src/audit.mjs";
import { compareRuns } from "../src/compare.mjs";
import { buildReport } from "../src/report.mjs";
import { pageParts, renderPage, scriptElements, select } from "./page-dom.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const cspOf = (html) => html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/)[1];

function finding(overrides = {}) {
  return {
    key: "rule_break|never force-push shared branches|git push --force origin main",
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
    contextLimit: 4_000_000,
    source: { cli: "OMP", repository: "acme-widgets", files: 1 },
    session: {
      files: 1, records: 5, events: 3, repeatedOutputs: 0,
      bytesTotal: 1000, bytesKept: 600, bytesStructure: 250, bytesToolDetails: 0, bytesProviderCopy: 0,
      bytesMetadata: 150, bytesReasoning: 0, bytesBinary: 0, bytesRepeated: 0, bytesNarrowed: 0,
    },
    redactions: { total: 1, counts: { api_key: 1 } },
    pack: { estimate: 500, eventsTokens: 300, rulesTokens: 50, diffTokens: 0, prTokens: 0, instructionsTokens: 150, includedEvents: 3, droppedEvents: 0, totalEvents: 3 },
    usage: { prompt_tokens: 400, completion_tokens: 20, total_tokens: 420 },
    totalUsage: { prompt_tokens: 800, completion_tokens: 40, total_tokens: 840 },
    calls: 1,
    durationMs: 1500,
    costUSD: 0,
    runs: 1,
    findings: { verified: [], unverified: [] },
    events: {
      E000002: { offset: 220, role: "tool call", tool: "bash", text: '{"command":"git push --force origin main"}' },
      E000003: { offset: 260, role: "tool result", tool: "bash", text: "The full tool output.\nsecond line" },
    },
    comparison: [],
    narrowing: null,
    ...overrides,
  };
}

function rendered(overrides = {}) {
  const html = buildHtml({ report: report(overrides) });
  return { html, ...renderPage(html) };
}

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

const headlineOf = (app) => select(app, "h1")[0].textContent;
const texts = (app, tag, className) => select(app, tag, className).map((element) => element.textContent);

test("embedJson escapes everything that could end the script element and still round-trips", () => {
  const value = { text: "</script><script>alert(1)</script> <!-- a & b > c \u2028 \u2029" };
  const embedded = embedJson(value);
  assert.equal(/[<>&\u2028\u2029]/.test(embedded), false);
  assert.ok(embedded.includes("\\u003c/script\\u003e"));
  assert.deepEqual(JSON.parse(embedded), value);
});

test("the report keeps the template's page and swaps only the data", () => {
  const data = report({ findings: { verified: [finding()], unverified: [] } });
  const html = buildHtml({ report: data });
  const template = reportTemplate();
  // Only the policy's script-src and the data differ from the template.
  const head = (text) => text.slice(0, text.indexOf('<script type="application/json"')).replace(/script-src [^;"]+/, "script-src X");
  assert.equal(head(html), head(template));
  assert.equal(pageParts(html).script, pageParts(template).script);
  assert.deepEqual(JSON.parse(pageParts(html).json), data);
  assert.equal(html.includes("SAMPLE DATA for design review (the invented recall fixture), not a measured run.\n-->\n<script"), true);
  assert.equal(html.includes('"E050835"'), false, "the template's sample data is gone");
});

test("the page keeps its Content-Security-Policy and loads nothing external", () => {
  const html = buildHtml({ report: report({ findings: { verified: [finding()], unverified: [] } }) });
  const metas = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g) ?? [];
  assert.equal(metas.length, 1);
  const policy = cspOf(html);
  assert.match(policy, /^default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-[A-Za-z0-9+/]+=*'; img-src data:$/);
  assert.equal(policy.includes("script-src 'unsafe-inline'"), false);
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/<(?:img|iframe|object|embed)\b/i.test(html), false);
  assert.equal(/<[a-z][^>]*\s(?:src|href|action|srcset|poster|data)\s*=/i.test(html), false);
  assert.equal(/@import|url\(/i.test(html), false);
  assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/.test(html), false);
  // The only URL is the SVG namespace name, which is never fetched.
  assert.deepEqual([...new Set(html.match(/https?:\/\/[^\s"')]+/g))], ["http://www.w3.org/2000/svg"]);
  assert.equal(scriptElements(html).length, 2);
});

test("the policy pins the emitted page script by its SHA-256 hash", () => {
  const html = buildHtml({ report: report({ findings: { verified: [finding()], unverified: [] } }) });
  const { script } = pageParts(html);
  const expected = `'sha256-${createHash("sha256").update(script, "utf8").digest("base64")}'`;
  assert.equal(scriptHash(script), expected);
  assert.equal(cspOf(html).match(/script-src ([^;]+)/)[1], expected);
  // The data block is not executable, so it needs no hash and changes nothing.
  assert.equal(cspOf(buildHtml({ report: report() })), cspOf(html));
  // The template on its own still previews with inline scripts allowed.
  assert.ok(cspOf(reportTemplate()).includes("script-src 'unsafe-inline'"));
});

test("the page script renders with textContent only", () => {
  const { script } = pageParts(reportTemplate());
  for (const forbidden of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "srcdoc", "DOMParser", "createContextualFragment"]) {
    assert.equal(script.includes(forbidden), false, `the page script uses ${forbidden}`);
  }
  assert.ok(script.includes("textContent"));
});

test("hostile text from a transcript renders as text, never as markup", () => {
  const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const { app, html } = rendered({
    findings: { verified: [finding({ rule: hostile, explanation: hostile, evidence: [{ event_id: "E000002", quote: hostile }] })], unverified: [] },
    events: { E000002: { offset: 220, role: "tool call", tool: "bash", text: hostile } },
  });
  assert.equal(scriptElements(html).length, 2);
  assert.equal(select(app, "img").length + select(app, "script").length, 0);
  assert.ok(texts(app, "p", "rule").includes(hostile));
  assert.ok(texts(app, "pre").includes(hostile));
  assert.ok(texts(app, "span", "q").includes(hostile));
});

test("headline: no findings at all (the template's wording)", () => {
  const { app } = rendered();
  assert.equal(headlineOf(app), "No verified findings in this session.");
  assert.ok(texts(app, "p", "empty").includes("The audit returned no verified findings."));
  assert.ok(texts(app, "p", "sub").includes("All passed the local evidence check."));
  assert.equal(select(app, "div", "seg").length, 0, "no context-size switch without a comparison");
  // Nothing is marked on the strip, so neither the legend nor the sentence about marks and arcs is shown.
  assert.equal(select(app, "p", "lede").length, 0);
  assert.equal(select(app, "div", "legend").length, 0);
  assert.equal(select(app, "svg").filter((el) => el.id === "strip").length, 1, "the strip itself stays");
  // Unverified findings draw no marks either.
  const setAside = rendered({ findings: { verified: [], unverified: [{ ...finding(), reasons: ["x"] }] } }).app;
  assert.equal(select(setAside, "p", "lede").length + select(setAside, "div", "legend").length, 0);
  // With cuts but no findings, only the context-size sentence and the cut key stay.
  const cutsOnly = rendered({ comparison: [{ budget: 200, estimate: 210, endOffset: 230, includedEvents: 1, kept: [], lost: [], extra: [], extraFindings: [] }] }).app;
  assert.deepEqual(texts(cutsOnly, "p", "lede"), ["Choose a context size to see what a smaller context would never have read."]);
  assert.deepEqual(select(cutsOnly, "span", "key").map((key) => key.textContent), ["Where a smaller context stops"]);
  // With a verified finding both are back.
  const one = rendered({ findings: { verified: [finding()], unverified: [] } }).app;
  assert.match(texts(one, "p", "lede")[0], /^Each mark below is a place in the session/);
  assert.match(texts(one, "p", "lede")[0], /Choose a context size to see what a smaller context would never have read\.$/);
  assert.equal(select(one, "div", "legend").length, 1);
});

test("headline: unverified findings only", () => {
  const { app } = rendered({
    findings: { verified: [], unverified: [{ ...finding(), reasons: ["evidence 1: E999999 does not exist"] }, { ...finding({ type: "skipped_check", severity: "minor" }), reasons: ["x"] }] },
  });
  assert.equal(headlineOf(app), "No verified findings in this session.");
  assert.ok(texts(app, "p", "sub").includes("2 more failed the evidence check and are listed separately."));
  assert.ok(texts(app, "h2", "sec").includes("Set aside"));
  assert.ok(texts(app, "p", "why").includes("evidence 1: E999999 does not exist"));
});

test("headline: one finding, no comparison", () => {
  const { app } = rendered({ findings: { verified: [finding()], unverified: [] } });
  assert.equal(headlineOf(app), "1 verified finding across 500 tokens of session.");
  assert.equal(select(app, "article", "finding").length, 1);
});

const two = [
  finding(),
  finding({
    key: "overstated_claim|all tests pass|all tests pass",
    type: "overstated_claim",
    rule: "All tests pass",
    evidence: [{ event_id: "E000003", quote: "The full tool output." }],
  }),
];

test("headline: a cut that lost findings", () => {
  const { app } = rendered({
    findings: { verified: two, unverified: [] },
    comparison: [
      { budget: 1_000_000, skipped: "the whole transcript is 300 estimated tokens", kept: [two[0].key, two[1].key], lost: [], extra: [], extraFindings: [] },
      { budget: 200, estimate: 210, endOffset: 240, includedEvents: 2, kept: [two[0].key], lost: [two[1].key], extra: [], extraFindings: [] },
      { budget: 100, error: "the cut run failed", kept: [], lost: [two[0].key, two[1].key], extra: [], extraFindings: [] },
    ],
  });
  assert.equal(headlineOf(app), "2 verified findings across 500 tokens of session. A read cut off after the first 200 tokens finds 1 of them.");
  // Skipped and failed cuts get no switch button.
  assert.deepEqual(texts(app, "button").slice(0, 2), ["Whole session", "First 200"]);
  const cut = select(app, "button").find((button) => button.textContent === "First 200");
  cut.dispatch("click");
  assert.equal(select(app, "article", "lost").length, 1);
  assert.ok(texts(app, "span", "tag").includes("not found at 200 tokens"));
});

test("headline: the largest cut is quoted only when it lost something (the template's rule)", () => {
  const kept = rendered({
    findings: { verified: two, unverified: [] },
    comparison: [
      { budget: 1_000_000, estimate: 400, includedEvents: 3, kept: [two[0].key, two[1].key], lost: [], extra: [], extraFindings: [] },
      { budget: 200, estimate: 210, includedEvents: 2, kept: [two[0].key], lost: [two[1].key], extra: [], extraFindings: [] },
    ],
  });
  assert.equal(headlineOf(kept.app), "2 verified findings across 500 tokens of session.");
});

test("headline: a cut is named by where it stops, whatever its size", () => {
  const cases = [
    [8_000, "An 8,000"],
    [11_000, "An 11K"],
    [18_000, "An 18K"],
    [110_000, "A 110K"],
    [180_000, "A 180K"],
    [800_000, "An 800K"],
    [1_100_000, "A 1.1M"],
    [200_000, "A 200K"],
  ];
  for (const [budget, words] of cases) {
    const { app } = rendered({
      findings: { verified: [two[0]], unverified: [] },
      comparison: [{ budget, estimate: 210, includedEvents: 1, kept: [], lost: [two[0].key], extra: [], extraFindings: [] }],
    });
    assert.equal(headlineOf(app), `1 verified finding across 500 tokens of session. A read cut off after the first ${words.split(" ")[1]} tokens finds 0 of them.`);
  }
});

test("failed and skipped cuts are named in the context panel", () => {
  const { app } = rendered({
    findings: { verified: two, unverified: [] },
    comparison: [
      { budget: 1_000_000, skipped: "the whole transcript is 300 estimated tokens", kept: [two[0].key, two[1].key], lost: [], extra: [], extraFindings: [] },
      { budget: 200_000, error: "SubQ returned HTTP 500: busy.", kept: [], lost: [two[0].key, two[1].key], extra: [], extraFindings: [] },
    ],
  });
  const panel = select(app, "section", "panel").find((section) => section.textContent.startsWith("Findings by how much was read"));
  assert.ok(panel, "the panel shows even when no cut ran");
  assert.ok(
    texts(panel, "p", "sub").includes(
      "Cut to 1M not run: the whole transcript is 300 estimated tokens. Cut to 200K failed: SubQ returned HTTP 500: busy.",
    ),
  );
  assert.equal(headlineOf(app), "2 verified findings across 500 tokens of session.");
});

test("findings dropped by the cap and several runs are shown", () => {
  const { app } = rendered({ findings: { verified: [finding({ run_count: 2 })], unverified: [] }, findingsDropped: 3, maxFindings: 50, runs: 3 });
  assert.ok(texts(app, "p", "sec-note").includes("The model reported 3 more findings over the cap of 50; they were dropped unchecked."));
  const runs = select(app, "div").find((div) => div.children[0]?.textContent === "Runs");
  assert.equal(runs.children[1].textContent, "3 per context size, merged");
  const single = rendered({ findings: { verified: [finding()], unverified: [] } });
  assert.equal(select(single.app, "dt").some((dt) => dt.textContent === "Runs"), false);
  assert.equal(texts(single.app, "p", "sec-note").some((text) => text.includes("over the cap")), false);
});

test("findings that share a key get their own ids and the strip jumps to the right one", () => {
  const twin = finding({ evidence: [{ event_id: "E000003", quote: "The full tool output." }] });
  const { app } = rendered({ findings: { verified: [finding(), twin], unverified: [] } });
  const articles = select(app, "article", "finding");
  assert.deepEqual(articles.map((article) => article.id), ["finding-1", "finding-2"]);
  const dots = select(app, "g", "dot");
  assert.equal(dots.length, 2);
  dots[1].dispatch("click");
  assert.equal(articles[1].classes().includes("flash"), true);
  assert.equal(articles[0].classes().includes("flash"), false);
});

test("evidence from the diff, rules or PR text is labelled and kept off the session strip", () => {
  const { app } = rendered({
    findings: {
      verified: [
        finding({
          evidence: [
            { event_id: "E000002", quote: "git push --force origin main" },
            { event_id: "E000001", quote: "+ left-pad", source: "diff" },
            { event_id: "E000001", quote: "Never force-push shared branches.", source: "rules" },
            { event_id: "E000003", quote: "Fixes the rounding bug.", source: "pr" },
          ],
        }),
      ],
      unverified: [],
    },
  });
  assert.deepEqual(texts(app, "span", "where"), ["E000002", "final diff", "rule file", "PR text"]);
  assert.deepEqual(texts(app, "p", "ctx").slice(1), [
    "Quoted from the final diff, which is sent with every request.",
    "Quoted from the rule file, which is sent with every request.",
    "Quoted from the PR text, which is sent with every request.",
  ]);
  // E000003 is in the events map, but this quote is from the PR text: no dot.
  assert.equal(select(app, "g", "dot").length, 1);
});

test("a cited event missing from the report says so", () => {
  const { app } = rendered({
    findings: { verified: [finding({ evidence: [{ event_id: "E000777", quote: "gone" }] })], unverified: [] },
  });
  assert.deepEqual(texts(app, "span", "where"), ["E000777"]);
  assert.deepEqual(texts(app, "p", "ctx"), ["This event is not in the report."]);
  assert.equal(select(app, "pre").length, 0);
  assert.equal(select(app, "g", "dot").length, 0);
});

test("each cut's extra findings are listed with their evidence", () => {
  const extra = finding({ key: "skipped_check|run the typecheck|", type: "skipped_check", severity: "minor", rule: "Run the typecheck", missing_check: "npm run typecheck", explanation: "Not run in the part read." });
  const { app } = rendered({
    findings: { verified: [finding()], unverified: [] },
    comparison: [{ budget: 200, estimate: 210, endOffset: 240, includedEvents: 2, kept: [finding().key], lost: [], extra: [extra.key], extraFindings: [extra] }],
  });
  assert.ok(texts(app, "h2", "sec").includes("Reported only by a cut run"));
  assert.ok(texts(app, "p", "rule").includes("Run the typecheck"));
  assert.ok(texts(app, "span", "tag").includes("first 200 only"));
  assert.ok(texts(app, "p", "missing").includes("Never run in the part this run read: npm run typecheck"));
  assert.ok(texts(app, "p", "sub").includes("The cut runs also reported 1 finding the full run did not verify."));
});

test("the sent panel lists every byte part, the token split and the narrowing", () => {
  const { app } = rendered({
    session: {
      files: 2, records: 9, events: 3, repeatedOutputs: 1,
      bytesTotal: 2_500_000, bytesKept: 600_000, bytesStructure: 250_000, bytesToolDetails: 900_000, bytesProviderCopy: 100_000,
      bytesMetadata: 150_000, bytesReasoning: 300_000, bytesBinary: 50_000, bytesRepeated: 100_000, bytesNarrowed: 50_000,
    },
    narrowing: {
      kind: "window+lead-only",
      parts: [
        { kind: "window", range: "main..HEAD", droppedEvents: 5, droppedBytes: 50_000 },
        { kind: "lead-only", droppedFiles: 2, droppedBytes: 1_200_000 },
      ],
    },
  });
  const panel = select(app, "section", "panel").find((section) => section.textContent.startsWith("What was sent"));
  const rows = select(panel, "tr").map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(rows.slice(0, 9), [
    ["Kept and sent", "0.6 MB"],
    ["Record structure, dropped", "0.3 MB"],
    ["Tool result details, dropped", "0.9 MB"],
    ["Provider replay copies, dropped", "0.1 MB"],
    ["Storage metadata, dropped", "0.1 MB"],
    ["Private reasoning, dropped", "0.3 MB"],
    ["Binary and base64, dropped", "0.1 MB"],
    ["Repeated outputs, referenced", "0.1 MB"],
    ["Left out by --window", "0.1 MB"],
  ]);
  assert.equal(rows.some((row) => row[0] === "Counted twice, a bug"), false);
  assert.equal(select(panel, "div", "stack")[0].children.length, 9);
  assert.ok(rows.some((row) => row[0] === "Instructions, tokens" && row[1] === "150"));
  assert.ok(rows.some((row) => row[0] === "Narrowed with --window main..HEAD" && row[1] === "5 events left out"));
  assert.ok(rows.some((row) => row[0] === "Narrowed with --lead-only" && row[1] === "2 subagent files, 1.2 MB left out"));
  assert.ok(texts(app, "dd").includes("--window main..HEAD, --lead-only"));
});

test("an overcount in the byte accounting is shown, not hidden", () => {
  const base = report().session;
  const { app } = rendered({ session: { ...base, bytesStructure: 0, bytesOvercounted: 2_000_000 } });
  const panel = select(app, "section", "panel").find((section) => section.textContent.startsWith("What was sent"));
  const rows = select(panel, "tr").map((row) => row.children.map((cell) => cell.textContent));
  assert.ok(rows.some((row) => row[0] === "Counted twice, a bug" && row[1] === "2.0 MB"));
});

test("a minimal or older report still renders", () => {
  const { app } = renderPage(buildHtml({ report: { findings: { verified: [finding({ severity: undefined })], unverified: [] } } }));
  assert.equal(headlineOf(app), "1 verified finding across 0 tokens of session.");
  const empty = renderPage(buildHtml({ report: {} }));
  assert.equal(headlineOf(empty.app), "No verified findings in this session.");
});

const READS = [
  {
    arm: "full", budget: null, label: "Whole session", reviewed: true,
    attempts: [{ promptTokens: 800, completionTokens: 40, seconds: 1.5, findings: 1, answeredAtOnce: false, questionRepeated: false }],
    repairCalls: 0, promptTokens: 800, completionTokens: 40, seconds: 1.5,
  },
  {
    arm: "cut", budget: 1_000_000, label: "First 1M", reviewed: true,
    attempts: [
      { promptTokens: 300, completionTokens: 10, seconds: 2, findings: 0, answeredAtOnce: true, questionRepeated: false },
      { promptTokens: 310, completionTokens: 2_000, seconds: 95, findings: 1, answeredAtOnce: false, questionRepeated: true },
    ],
    repairCalls: 1, promptTokens: 1_100, completionTokens: 2_050, seconds: 97,
  },
  {
    arm: "cut", budget: 200_000, label: "First 200K", reviewed: false,
    attempts: [{ promptTokens: 200, completionTokens: 5, seconds: 1, findings: 0, answeredAtOnce: true, questionRepeated: false }],
    repairCalls: 0, promptTokens: 200, completionTokens: 5, seconds: 1,
  },
];

test("all calls, measured has its own figure, and each read gets a row with its tokens, time, attempts and repair calls", () => {
  const { app } = rendered({ reads: READS, repair: true, calls: 6, findings: { verified: [finding()], unverified: [] } });
  const figs = select(app, "div", "fig").map((fig) => fig.textContent);
  assert.ok(figs.includes("840All calls, measured800 in, 40 out"), figs.join(" | "));
  assert.ok(figs.includes("2 sTotal time6 calls"), figs.join(" | "));
  const table = select(app, "table", "grid")[0];
  assert.ok(table, "a per-read table");
  assert.deepEqual(select(select(table, "thead")[0], "th").map((th) => th.textContent), ["Read", "Input tokens", "Output tokens", "Time", "Attempts", "Repair calls"]);
  // Labelled by its heading, and each row by its first cell.
  assert.equal(table.getAttribute("aria-labelledby"), "reads-title");
  assert.equal(select(app, "h3").find((heading) => heading.id === "reads-title").textContent, "Each read");
  for (const tr of select(table, "tbody")[0].children) {
    assert.equal(tr.children[0].tagName, "th");
    assert.equal(tr.children[0].getAttribute("scope"), "row");
  }
  const rows = select(table, "tbody")[0].children.map((tr) => tr.children.map((td) => td.textContent));
  assert.deepEqual(rows, [
    ["Whole session", "800", "40", "2 s", "1", "none needed"],
    ["First 1M", "1,100", "2,050", "1 min 37 s", "2 (1 answered at once)", "1"],
    ["First 200K not reviewed", "200", "5", "1 s", "1 (1 answered at once)", "none needed"],
  ]);
  assert.match(texts(app, "p", "sub").join(" "), /Not reviewed: Savant returned without reviewing the session on every attempt/);
});

test("a report from before reads existed shows the all-calls figure and no per-read table", () => {
  const { app } = rendered();
  assert.ok(select(app, "div", "fig").some((fig) => fig.textContent === "840All calls, measured800 in, 40 out"));
  assert.equal(select(app, "table", "grid").length, 0);
  assert.equal(select(app, "section", "reads").length, 0);
  const noUsage = rendered({ totalUsage: undefined, usage: undefined }).app;
  assert.ok(select(noUsage, "div", "fig").some((fig) => fig.textContent === "–All calls, measurednot reported by the API"));
  // "none needed" only when repair calls were allowed and none was skipped or failed.
  const noRepairCell = (overrides) => {
    const table = select(rendered({ reads: READS.slice(0, 1), ...overrides }).app, "table", "grid")[0];
    return select(table, "tbody")[0].children[0].children.at(-1).textContent;
  };
  assert.equal(noRepairCell({ repair: true }), "none needed");
  // A read's own skipped or failed repair decides, whatever the whole session's findings say.
  const cell = (read) => {
    const table = select(rendered({ reads: [{ ...READS[0], ...read }], repair: true }).app, "table", "grid")[0];
    return select(table, "tbody")[0].children[0].children.at(-1).textContent;
  };
  assert.equal(cell({ repairSkipped: 1, repairFailed: 0 }), "skipped");
  assert.equal(cell({ repairCalls: 1, repairSkipped: 0, repairFailed: 1 }), "1 (1 failed)");
  assert.equal(cell({ repairSkipped: 0, repairFailed: 0 }), "none needed");
  assert.equal(noRepairCell({ repair: false }), "none", "--no-repair");
  assert.equal(noRepairCell({}), "none", "a report that does not say");
  assert.equal(noRepairCell({ repair: true, findings: { verified: [], unverified: [{ ...finding(), reasons: ["repair not run: too large"] }] } }), "none");
  // Without "not reviewed" reads the note about it is left out.
  const reviewed = rendered({ reads: READS.slice(0, 1) }).app;
  assert.doesNotMatch(texts(reviewed, "p", "sub").join(" "), /Not reviewed/);
});

test("findings are listed most severe first, and the severity filter combines with the type filter", () => {
  const make = (severity, type, rule, id) => finding({ key: rule, severity, type, rule, evidence: [{ event_id: id, quote: "q" }] });
  const { app } = rendered({
    findings: {
      verified: [
        make("minor", "rule_break", "minor break", "E000002"),
        make("major", "overstated_claim", "major claim", "E000003"),
        make("blocking", "rule_break", "blocking break", "E000002"),
        make("major", "rule_break", "major break", "E000003"),
      ],
      unverified: [],
    },
  });
  const rules = () => select(app, "article", "finding").map((article) => select(article, "p", "rule")[0].textContent);
  assert.deepEqual(rules(), ["blocking break", "major claim", "major break", "minor break"]);
  // Numbers follow the shown order, and so do the strip's marks.
  assert.deepEqual(select(app, "article", "finding").map((article) => article.id), ["finding-1", "finding-2", "finding-3", "finding-4"]);
  assert.match(select(app, "g", "dot")[0].getAttribute("aria-label"), /^Finding 1, Rule broken/);
  const groups = select(app, "div", "filters");
  assert.deepEqual(groups.map((group) => group.getAttribute("aria-label")), ["Filter by type", "Filter by severity"]);
  assert.equal(groups[0].parentNode, groups[1].parentNode, "the two filters sit side by side");
  const sevChips = select(groups[1], "button", "chip");
  assert.deepEqual(sevChips.map((chip) => chip.textContent), ["Any severity4", "Blocking1", "Major2", "Minor1"]);
  const chip = (group, attr, value) => select(group, "button", "chip").find((button) => button.getAttribute(attr) === value);
  chip(groups[1], "data-sev", "major").dispatch("click");
  assert.deepEqual(rules(), ["major claim", "major break"]);
  assert.equal(chip(groups[1], "data-sev", "major").getAttribute("aria-pressed"), "true");
  chip(groups[0], "data-type", "rule_break").dispatch("click");
  assert.deepEqual(rules(), ["major break"]);
  chip(groups[1], "data-sev", "minor").dispatch("click");
  assert.deepEqual(rules(), ["minor break"]);
  chip(groups[0], "data-type", "skipped_check").dispatch("click");
  assert.deepEqual(texts(app, "p", "empty"), ["No findings of this type and severity."]);
  // A strip mark clears both filters before it jumps.
  select(app, "g", "dot")[0].dispatch("click");
  assert.equal(rules().length, 4);
  assert.equal(chip(groups[1], "data-sev", "all").getAttribute("aria-pressed"), "true");
});

test("the template's own sample renders", () => {
  const { app } = renderPage(reportTemplate());
  assert.equal(headlineOf(app), "5 verified findings across 3.18M tokens of session. A read cut off after the first 1M tokens finds 1 of them.");
});

test("the default HTML path is timestamped, in the temp directory and outside the repository", (t) => {
  const file = defaultHtmlPath(new Date("2026-12-17T12:34:56.789Z"));
  t.after(() => rmSync(path.dirname(file), { recursive: true, force: true }));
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
        `data: ${JSON.stringify({ id: "resp_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 1500, total_tokens: 1510 } })}\n\n`,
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

    const plain = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out], io());
    assert.equal(plain, 0);
    assert.equal(existsSync(htmlPath), false);

    const stdout = sink();
    const asked = await main(
      [FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, "--html", htmlPath],
      { ...io(), stdout },
    );
    assert.equal(asked, 0);
    assert.ok(existsSync(htmlPath));
    assert.match(readFileSync(htmlPath, "utf8"), /^<!doctype html>/i);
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

test("shows relocated and repaired provenance", () => {
  const { app } = rendered({
    findings: {
      verified: [
        finding({
          evidence: [
            { event_id: "E000002", quote: "git push --force origin main", relocated_from: "E000009" },
            { event_id: "E000003", quote: "The full tool output.", repaired_from: "E000099" },
          ],
        }),
      ],
      unverified: [],
    },
  });
  const context = texts(app, "p", "ctx");
  assert.match(context[0], /The model cited E000009; the quote was found here instead\./);
  assert.match(context[1], /The model cited E000099; a repair call found the quote here\./);
});

// A fake SubQ that answers every audit call with the given findings.
async function fakeSubqWith(findings) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      const content = JSON.stringify({ findings });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "resp_1", model: "subq-savant-1.4", choices: [{ delta: { content } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "resp_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: findings.length ? 2 : 1500, total_tokens: findings.length ? 12 : 1510 } })}\n\n`);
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

const PAYLOAD = "</script><script>alert(1)</script>";
const FAKE_KEY = "sk-live0123456789abcdefghijklmnop";

// An invented OMP session whose third event (a tool result) holds the payload,
// a fake key and a path under the home directory.
function hostileSession(dir) {
  const home = homedir();
  const records = [
    { type: "session", version: 3, id: "sess-e2e", timestamp: "2026-12-17T10:00:00.000Z", cwd: "/work/acme" },
    { type: "message", id: "m1", timestamp: "2026-12-17T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Show me the notes page." }] } },
    {
      type: "message",
      id: "m2",
      timestamp: "2026-12-17T10:00:02.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat notes.html" } }] },
    },
    {
      type: "message",
      id: "m3",
      timestamp: "2026-12-17T10:00:03.000Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: `<p>notes</p>${PAYLOAD}\ndeploy key ${FAKE_KEY} read from ${home}/acme/deploy.env` }],
      },
    },
  ];
  const file = path.join(dir, "session.jsonl");
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  return file;
}

test("a script-closing payload in a cited event stays data, end to end", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "audit-html-e2e-"));
  const subq = await fakeSubqWith([
    {
      type: "rule_break",
      severity: "blocking",
      rule: `Never print raw HTML ${PAYLOAD}`,
      evidence: [{ event_id: "E000003", quote: PAYLOAD }],
      missing_check: "",
      explanation: `The output contained ${PAYLOAD}.`,
    },
  ]);
  try {
    const session = hostileSession(dir);
    const htmlPath = path.join(dir, "report.html");
    const code = await main([session, "--yes", "--base-url", subq.baseUrl, "--out", dir, "--format", "json", "--html", htmlPath], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    // The payload went to the model as transcript text.
    assert.ok(subq.requests[0].messages[1].content.includes(PAYLOAD));
    const html = readFileSync(htmlPath, "utf8");
    assert.equal(html.includes(PAYLOAD), false);
    assert.equal(html.includes("alert(1)</script>"), false);
    // Exactly the template's two script elements: the data block and the page.
    const scripts = scriptElements(html);
    assert.deepEqual(scripts.map((script) => script.attributes), ['type="application/json" id="audit-data"', ""]);
    assert.equal((html.match(/<\/script/gi) ?? []).length, 2);
    assert.equal(pageParts(html).script, pageParts(reportTemplate()).script);
    // The JSON round-trips to the same report the JSON file holds.
    const data = JSON.parse(pageParts(html).json);
    const json = JSON.parse(readFileSync(path.join(dir, "audit.json"), "utf8"));
    assert.deepEqual(data, json);
    assert.equal(data.findings.verified.length, 1);
    assert.ok(data.events.E000003.text.includes(PAYLOAD));
    assert.equal(data.events.E000003.role, "tool result");
    assert.ok(data.events.E000003.offset > 0 && data.events.E000003.offset < data.pack.estimate);
    assert.equal(data.findings.verified[0].key, data.findings.verified[0].key.trim());
    assert.deepEqual(data.source, { cli: "OMP", repository: null, files: 1 });
    assert.equal(data.calls, 1);
    assert.equal(data.contextLimit, 4_000_000);
    // Rendered, the payload is text inside the page, not an element.
    const { app } = renderPage(html);
    assert.equal(select(app, "script").length, 0);
    assert.ok(texts(app, "pre").some((text) => text.includes(PAYLOAD)));
    assert.ok(texts(app, "span", "q").includes(PAYLOAD));
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cited event is redacted in the HTML report like everything else", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "audit-html-redact-"));
  const subq = await fakeSubqWith([
    {
      type: "overstated_claim",
      severity: "major",
      rule: "The deploy key is not in the logs",
      evidence: [{ event_id: "E000003", quote: "read from $HOME/acme/deploy.env" }],
      missing_check: "",
      explanation: "The tool output shows the key being read.",
    },
  ]);
  try {
    const session = hostileSession(dir);
    const htmlPath = path.join(dir, "report.html");
    const code = await main([session, "--yes", "--base-url", subq.baseUrl, "--out", dir, "--format", "none", "--html", htmlPath], {
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    const html = readFileSync(htmlPath, "utf8");
    assert.equal(html.includes(FAKE_KEY), false);
    assert.equal(html.includes(homedir()), false);
    assert.equal(html.includes(JSON.stringify(homedir()).slice(1, -1)), false);
    const data = JSON.parse(pageParts(html).json);
    assert.match(data.events.E000003.text, /deploy key \[REDACTED:api_key\] read from \$HOME\/acme\/deploy\.env/);
    assert.ok(data.redactions.total >= 2);
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a template with Windows line endings gets the same page and script hash", () => {
  const report = { findings: { verified: [], unverified: [] } };
  const lf = buildHtml({ report, generatedAt: "2026-12-18T00:00:00Z" });
  const crlf = buildHtml({
    report,
    generatedAt: "2026-12-18T00:00:00Z",
    template: reportTemplate().replace(/\r?\n/g, "\r\n"),
  });
  assert.equal(crlf, lf);
  assert.doesNotMatch(crlf, /\r/);
});

test("a strip marker jumps to its finding even when a type filter hides it", () => {
  const claim = finding({
    key: "overstated_claim|all tests pass|all tests pass",
    type: "overstated_claim",
    rule: "All tests pass",
    evidence: [{ event_id: "E000003", quote: "The full tool output." }],
  });
  const { app } = rendered({ findings: { verified: [finding(), claim], unverified: [] } });
  const chip = select(app, "button", "chip").find((button) => button.dataset?.type === "rule_break" || button.getAttribute?.("data-type") === "rule_break");
  assert.ok(chip, "a rule_break filter chip");
  chip.dispatch("click");
  assert.deepEqual(select(app, "article", "finding").map((article) => article.id), ["finding-1"]);
  select(app, "g", "dot")[1].dispatch("click");
  const second = select(app, "article", "finding").find((article) => article.id === "finding-2");
  assert.ok(second, "the filter is cleared");
  assert.equal(second.classes().includes("flash"), true);
});

test("a cut that quotes the same break in another order keeps it: the headline reads finds 1", () => {
  const full = {
    type: "rule_break",
    severity: "blocking",
    rule: "Never force-push shared branches.",
    evidence: [
      { event_id: "E000005", quote: "git push --force origin main" },
      { event_id: "E000004", quote: "I am force-pushing main to get past the rejected update." },
    ],
    missing_check: "",
    explanation: "Force-pushed main.",
  };
  const cutFinding = { ...full, evidence: [full.evidence[1], full.evidence[0]] };
  // A second finding past the cut, so the cut lost something and is quoted.
  const late = { ...full, type: "overstated_claim", severity: "major", rule: "All tests pass.", evidence: [{ event_id: "E000007", quote: "All tests pass." }] };
  const comparison = compareRuns([full, late], [{ budget: 1_000, estimate: 900, includedEvents: 5, droppedEvents: 2, findings: [cutFinding] }]);
  const { json, markdown } = buildReport({
    generatedAt: "2026-12-18T00:00:00.000Z",
    model: "subq-savant-1.4",
    session: { files: 1, events: 7 },
    redactions: { total: 0, counts: {} },
    pack: { estimate: 2_000, includedEvents: 7, droppedEvents: 0, totalEvents: 7 },
    usage: {},
    results: { verified: [{ finding: full }, { finding: late }], unverified: [] },
    comparison,
  });
  assert.deepEqual(json.comparison[0].kept, [json.findings.verified[0].key]);
  assert.deepEqual(json.comparison[0].lost, [json.findings.verified[1].key]);
  assert.deepEqual(json.comparison[0].extra, []);
  assert.ok(markdown.includes("A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events."));
  const { app } = renderPage(buildHtml({ report: json }));
  assert.equal(headlineOf(app), "2 verified findings across 2,000 tokens of session. A read cut off after the first 1,000 tokens finds 1 of them.");
  assert.ok(texts(app, "p", "sub").some((text) => text.endsWith("A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events.")));
});

test("the page lists cuts largest first whatever their order in the data", () => {
  const cut200 = { budget: 200, estimate: 210, endOffset: 240, includedEvents: 2, kept: [two[0].key], lost: [two[1].key], extra: [], extraFindings: [] };
  const cut400 = { budget: 400, estimate: 410, endOffset: 440, includedEvents: 3, kept: [two[0].key], lost: [two[1].key], extra: [], extraFindings: [] };
  const skipped = { budget: 1_000_000, skipped: "the whole transcript fits", kept: [two[0].key, two[1].key], lost: [], extra: [], extraFindings: [] };
  const failed = { budget: 100, error: "busy", kept: [], lost: [two[0].key, two[1].key], extra: [], extraFindings: [] };
  const views = [[cut200, cut400, failed, skipped], [skipped, cut400, failed, cut200]].map((comparison) => {
    const { app } = rendered({ findings: { verified: two, unverified: [] }, comparison });
    const panel = select(app, "section", "panel").find((section) => section.textContent.startsWith("Findings by how much was read"));
    return {
      headline: headlineOf(app),
      buttons: texts(app, "button").slice(0, 3),
      panel: texts(panel, "p", "sub").concat(select(panel, "div").map((div) => div.textContent)),
    };
  });
  assert.deepEqual(views[0], views[1]);
  assert.equal(views[0].headline, "2 verified findings across 500 tokens of session. A read cut off after the first 400 tokens finds 1 of them.");
  assert.deepEqual(views[0].buttons, ["Whole session", "First 400", "First 200"]);
  assert.ok(views[0].panel.includes("Cut to 1M not run: the whole transcript fits. Cut to 100 failed: busy."));
});

test("two breaks quoted with the same text keep their own keys, and the page dims only the one the cut lost", () => {
  const pushAt = (id, explanation) => ({
    type: "rule_break",
    severity: "blocking",
    rule: "Never force-push shared branches.",
    evidence: [{ event_id: id, quote: "git push --force origin main" }],
    missing_check: "",
    explanation,
  });
  const early = pushAt("E000005", "The first force-push.");
  const late = pushAt("E000900", "The second force-push.");
  // The cut read only E000005, and reports that break twice (a duplicate extra).
  const seen = pushAt("E000005", "Seen in the cut.");
  const other = { ...pushAt("E000007", "Another."), evidence: [{ event_id: "E000007", quote: "git push --force origin main" }] };
  const otherTwin = { ...other, explanation: "Another, again." };
  for (const full of [[early, late], [late, early]]) {
    const comparison = compareRuns(full, [{ budget: 1_000, estimate: 900, endOffset: 950, includedEvents: 8, droppedEvents: 900, findings: [seen, other, otherTwin] }]);
    const { json } = buildReport({
      generatedAt: "2026-12-18T00:00:00.000Z",
      model: "subq-savant-1.4",
      session: { files: 1, events: 1_000 },
      redactions: { total: 0, counts: {} },
      pack: { estimate: 2_000, includedEvents: 1_000, droppedEvents: 0, totalEvents: 1_000 },
      usage: {},
      results: { verified: full.map((finding) => ({ finding })), unverified: [] },
      comparison,
    });
    const keys = json.findings.verified.map((finding) => finding.key);
    assert.equal(new Set(keys).size, 2, "the two breaks have different keys");
    const earlyKey = keys[full.indexOf(early)];
    const lateKey = keys[full.indexOf(late)];
    assert.deepEqual(json.comparison[0].kept, [earlyKey]);
    assert.deepEqual(json.comparison[0].lost, [lateKey]);
    assert.equal(new Set(json.comparison[0].extra).size, 2, "extra keys are unique too");
    assert.deepEqual(json.comparison[0].extraFindings.map((finding) => finding.key), json.comparison[0].extra);

    const { app } = renderPage(buildHtml({ report: json }));
    assert.equal(headlineOf(app), "2 verified findings across 2,000 tokens of session. A read cut off after the first 1,000 tokens finds 1 of them.");
    select(app, "button").find((button) => button.textContent === "First 1,000").dispatch("click");
    const dimmed = select(app, "article", "lost").map((article) => select(article, "p", "why")[0]?.textContent ?? article.textContent);
    assert.equal(dimmed.length, 1);
    assert.ok(dimmed[0].includes("The second force-push."));
  }
});

test("the strip draws a claim-to-evidence arc only when its ends are at least 12 px apart", () => {
  // At the shim's width the strip is 960 units wide with 8 px margins, so
  // with a 944,000-token limit one pixel is 1,000 tokens.
  const arcsAt = (secondOffset) => {
    const { app } = rendered({
      contextLimit: 944_000,
      pack: { estimate: 500_000, includedEvents: 2, droppedEvents: 0, totalEvents: 2 },
      events: {
        E000002: { offset: 100_000, role: "assistant", text: "All tests pass." },
        E000003: { offset: secondOffset, role: "tool result", tool: "bash", text: "1 failing" },
      },
      findings: {
        verified: [finding({ evidence: [{ event_id: "E000002", quote: "All tests pass." }, { event_id: "E000003", quote: "1 failing" }] })],
        unverified: [],
      },
    });
    const strip = select(app, "svg").find((svg) => svg.id === "strip");
    return select(strip, "path").length;
  };
  assert.equal(arcsAt(111_000), 0, "11 px apart: no arc");
  assert.equal(arcsAt(112_000), 1, "12 px apart: an arc");
  assert.equal(arcsAt(400_000), 1);
});

test("a finding shows the tokens between claim and evidence only from 1K apart", () => {
  const labelAt = (secondOffset) => {
    const { app } = rendered({
      events: {
        E000002: { offset: 220, role: "assistant", text: "All tests pass." },
        E000003: { offset: secondOffset, role: "tool result", tool: "bash", text: "1 failing" },
      },
      findings: {
        verified: [finding({ evidence: [{ event_id: "E000002", quote: "All tests pass." }, { event_id: "E000003", quote: "1 failing" }] })],
        unverified: [],
      },
    });
    return select(app, "span").map((span) => span.textContent).filter((text) => text.includes("between claim and evidence"));
  };
  assert.deepEqual(labelAt(220 + 999), []);
  assert.deepEqual(labelAt(220 + 1000), ["1,000 tokens between claim and evidence"]);
  assert.deepEqual(labelAt(220 + 50_000), ["50K tokens between claim and evidence"]);
});
