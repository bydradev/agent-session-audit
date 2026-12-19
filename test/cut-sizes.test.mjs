// What a cut's size means and what its request really sends: a cut's budget
// covers the session's events only, and the rules and diff are sent on top.
// Presentation only: what is sent is pinned by the golden hashes in
// review-fixes.test.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { planCalls, planLines, readTimeLine, REVIEWED_READ_TIMES, runAudit } from "../src/audit.mjs";
import { buildHtml } from "../src/html.mjs";
import { createPrompter } from "../src/interactive.mjs";
import { buildReport } from "../src/report.mjs";
import { summaryText } from "../src/summary.mjs";
import {
  CLOSE_RATIO,
  createProgress,
  cutSize,
  requestIsClose,
  rulesDiffExceed,
  rulesDiffNote,
  stepLabel,
} from "../src/terminal.mjs";
import { renderPage, select } from "./page-dom.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const KEY_ENV = { SUBQ_API_KEY: "test-key" };

function sink({ tty = false } = {}) {
  let text = "";
  return { isTTY: tty, write: (chunk) => (text += chunk), get text() { return text; } };
}

test("a cut keeps the short form while its request is within 25% of its budget", () => {
  assert.equal(CLOSE_RATIO, 1.25);
  // The demo: 1M sends about 1.16M, 200K about 230K.
  assert.equal(cutSize(1_000_000, 1_157_000), "1M");
  assert.equal(cutSize(200_000, 230_000), "200K");
  assert.equal(cutSize(200_000, 250_000), "200K");
  assert.equal(requestIsClose(200_000, 250_001), false);
  // A real session: a 437K-token diff on every read.
  assert.equal(cutSize(200_000, 676_000), "200K of the session (676K with rules and diff)");
  // Unknown request size (older audit.json): the short form.
  assert.equal(cutSize(200_000, undefined), "200K");
  assert.equal(stepLabel({ kind: "audit", arm: 200_000, runs: 1, estimate: 676_000 }), "Reading the first 200K of the session");
  assert.equal(stepLabel({ kind: "audit", arm: 200_000, runs: 1, estimate: 230_000 }), "Reading the first 200K");
});

test("the preview names both sizes and warns, one line per cut, when the rules and diff alone exceed it", () => {
  const packed = { estimate: 2_360_000 };
  const cuts = [
    { budget: 1_000_000, pack: { estimate: 1_490_000, rulesTokens: 20_000, diffTokens: 437_000 } },
    { budget: 200_000, pack: { estimate: 676_000, rulesTokens: 20_000, diffTokens: 437_000 } },
  ];
  const lines = planLines({ plan: planCalls({ packed, cuts, runs: 1, repair: false }), runs: 1, estimate: packed.estimate, maxContext: 4_000_000 });
  assert.equal(
    lines.requests,
    "Requests: 3 (the whole session, then cut to 1M of the session (1.49M with rules and diff) and 200K of the session (676K with rules and diff))",
  );
  assert.deepEqual(lines.warnings, [
    "Note:   The rules and diff alone are about 457K tokens (estimated), more than the 200K cut, so that read is not what a 200K context could do.",
  ]);
  // The demo: close sizes, small rules and diff, no note.
  const demo = planLines({
    plan: planCalls({ packed, cuts: [{ budget: 200_000, pack: { estimate: 230_000, rulesTokens: 3_000, diffTokens: 9_000 } }], runs: 1, repair: false }),
    runs: 1,
    estimate: packed.estimate,
    maxContext: 4_000_000,
  });
  assert.equal(demo.requests, "Requests: 2 (the whole session, then cut to 200K)");
  assert.deepEqual(demo.warnings, []);
  assert.equal(rulesDiffExceed(200_000, 200_000), false);
  assert.equal(rulesDiffExceed(200_000, undefined), false);
});

test("the rough time line comes from the measured reads and does not scale by size", () => {
  assert.equal(REVIEWED_READ_TIMES.length, 4);
  const line = readTimeLine();
  assert.equal(
    line,
    "Time:   roughly: a reviewed read of a real session has taken about 5 to 11 minutes, and size did not predict the time; a read Savant skips comes back in under a minute and is asked again",
  );
  // One point says one time, with no claim about size.
  assert.match(readTimeLine([{ tokens: 2_360_000, seconds: 331 }]), /has taken about 5.5 minutes; a read Savant skips/);
  assert.equal(readTimeLine([]), null);
});

test("a real session's preview with a comparison shows the time line and the note; the consent flow is unchanged", { timeout: 20_000 }, async () => {
  const preview = async (extra) => {
    const stdout = sink();
    const asked = [];
    const prompter = createPrompter({ isTTY: true, ask: async (question) => (asked.push(question), "n"), stdout });
    const result = await runAudit(
      { sessions: [FIXTURE], baseUrl: "http://127.0.0.1:1/v1", compare: true, compareBudgets: [5], ...extra },
      { stdout, stderr: sink(), env: KEY_ENV, prompter },
    );
    return { text: stdout.text, asked, result };
  };
  const real = await preview({});
  assert.equal(real.result.aborted, true);
  assert.ok(real.asked.some((question) => /^Continue\?/.test(question)));
  assert.match(real.text, /  Note:   The rules and diff alone are about \d+ tokens \(estimated\), more than the 5 cut/);
  assert.match(real.text, /  Time:   roughly: a reviewed read of a real session has taken about 5 to 11 minutes/);
  assert.match(real.text, /cut to 5 of the session \(\d+ with rules and diff\)/);
  // The invented demo keeps its own figures: no time line.
  const demo = await preview({ inventedSession: true });
  assert.doesNotMatch(demo.text, /Time:/);
  // Without a comparison: no time line, no note.
  const plain = await preview({ compare: false });
  assert.doesNotMatch(plain.text, /Time:|Note:/);
});

test("progress columns stay aligned when (attempt 2 of 5) is added, also for a long cut label", () => {
  const out = sink();
  const progress = createProgress({ stdout: out, env: {}, now: () => 0, setTimer: () => null, clearTimer: () => {} });
  const full = { kind: "audit", arm: null, run: 1, runs: 1, estimate: 2_360_000, attempts: 5, labelWidth: 54 };
  progress({ phase: "start", ...full, attempt: 1 });
  progress({ phase: "retry", ...full, attempt: 1, completionTokens: 12 });
  progress({ phase: "start", ...full, attempt: 2 });
  progress({ phase: "done", ...full, attempt: 2, findings: 3 });
  const cut = { kind: "audit", arm: 200_000, run: 1, runs: 1, estimate: 676_000, attempts: 5, labelWidth: 54 };
  progress({ phase: "start", ...cut, attempt: 2 });
  const lines = out.text.trimEnd().split("\n").slice(1);
  assert.match(lines[2], /Reading the whole session \(attempt 2 of 5\)/);
  assert.match(lines[4], /Reading the first 200K of the session \(attempt 2 of 5\)/);
  const column = lines.map((line) => line.search(/\d[\d.]*[KM] tokens/));
  assert.ok(column.every((index) => index === column[0]), JSON.stringify(lines, null, 1));
  // Without a width from the plan, the widest attempt still sets the column from the first line.
  const bare = sink();
  const own = createProgress({ stdout: bare, env: {}, now: () => 0, setTimer: () => null, clearTimer: () => {} });
  own({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 2_360_000, attempts: 5, attempt: 1 });
  own({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 2_360_000, attempts: 5, attempt: 2 });
  const [a, b] = bare.text.trimEnd().split("\n").slice(1).map((line) => line.search(/2\.36M tokens/));
  assert.equal(a, b);
});

test("the summary's bars name the long form and keep their columns", () => {
  const finding = { type: "rule_break", severity: "major", rule: "r", evidence: [{ event_id: "E000001", quote: "q" }], explanation: "e" };
  const text = summaryText({
    verified: [{ finding }],
    unverified: [],
    comparison: [
      { budget: 1_000_000, estimate: 1_157_000, kept: [finding], lost: [], extra: [] },
      { budget: 200_000, estimate: 676_000, kept: [], lost: [finding], extra: [] },
    ],
    events: [],
    packed: { estimate: 2_360_000 },
    usage: {},
    stream: sink(),
    env: {},
  });
  const rows = text.split("\n").filter((line) => /^    (Whole session|First )/.test(line));
  assert.equal(rows.length, 3, text);
  assert.match(rows[1], /^    First 1M +1\.16M tokens/);
  assert.match(rows[2], /^    First 200K of the session +676K tokens/);
  const column = rows.map((row) => row.search(/\d[\d.]*[KM] tokens/));
  assert.ok(column.every((index) => index === column[0]), text);
});

const cutWith = (overrides) => ({
  budget: 200_000,
  estimate: 676_000,
  includedEvents: 10,
  droppedEvents: 20,
  kept: [],
  lost: [],
  extra: [],
  ...overrides,
});

function reportInput(comparison) {
  return {
    generatedAt: "2026-12-19T00:00:00.000Z",
    model: "subq-savant-1.4",
    baseUrl: "https://api.subq.ai/v1",
    session: { files: 1, events: 30, inputBytes: 1000, keptBytes: 900, references: 0, referencedBytes: 0 },
    sessionFiles: ["/Users/you/.omp/agent/sessions/x/lead.jsonl"],
    redactions: { total: 0, counts: {} },
    pack: { estimate: 2_360_000, includedEvents: 30, droppedEvents: 0, totalEvents: 30 },
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    durationMs: 1000,
    costUSD: 0,
    results: { verified: [], unverified: [] },
    comparison,
    maxFindings: 50,
    findingsDropped: 0,
    homeDir: "/Users/you",
  };
}

test("the Markdown and HTML reports add the note beside the comparison when it applies", () => {
  const note = rulesDiffNote(200_000, 457_000);
  const { markdown, json } = buildReport(reportInput([cutWith({ rulesDiffTokens: 457_000 })]));
  assert.ok(markdown.includes(`> ${note}`), markdown);
  assert.equal(json.comparison[0].rulesDiffTokens, 457_000);
  const page = renderPage(buildHtml({ report: json })).app;
  const panelNotes = select(page, "p", "cut-note").map((p) => p.textContent);
  assert.deepEqual(panelNotes, [note]);
  const buttons = select(page, "button").map((button) => button.textContent);
  assert.ok(buttons.includes("First 200K of the session (676K with rules and diff)"), buttons.join(" | "));

  // Below the budget: no note.
  const small = buildReport(reportInput([cutWith({ estimate: 230_000, rulesDiffTokens: 12_000 })]));
  assert.doesNotMatch(small.markdown, /rules and diff alone/);
  assert.equal(select(renderPage(buildHtml({ report: small.json })).app, "p", "cut-note").length, 0);
});

test("an older audit.json without rulesDiffTokens still renders, with no note", () => {
  const { json, markdown } = buildReport(reportInput([cutWith({})]));
  assert.equal("rulesDiffTokens" in json.comparison[0], false);
  assert.doesNotMatch(markdown, /rules and diff alone/);
  const page = renderPage(buildHtml({ report: json })).app;
  assert.equal(select(page, "p", "cut-note").length, 0);
  assert.ok(select(page, "section", "panel").length > 0);
});

// Review round 1 (PR #21).

const realCuts = [
  cutWith({ budget: 1_000_000, estimate: 1_490_000, rulesDiffTokens: 457_000, kept: [], lost: [] }),
  cutWith({ budget: 200_000, estimate: 676_000, rulesDiffTokens: 457_000, kept: [], lost: [] }),
];

function findingFor(rule) {
  return { verified: true, reasons: [], finding: { type: "rule_break", severity: "major", rule, evidence: [{ event_id: "E000001", quote: "q" }], missing_check: "", explanation: "e" } };
}

test("the HTML headline, overlay, lost tag and not-run line name a cut's request when it is much larger", () => {
  const one = findingFor("Never force-push");
  const two = findingFor("Run the tests");
  const input = reportInput([
    { ...realCuts[0], kept: [one.finding], lost: [two.finding] },
    { ...realCuts[1], kept: [], lost: [one.finding, two.finding], notRun: true, error: "not run: x" },
  ]);
  input.results = { verified: [one, two], unverified: [] };
  const { json } = buildReport(input);
  const page = renderPage(buildHtml({ report: json })).app;
  const h1 = select(page, "h1")[0].textContent;
  assert.match(h1, /A read cut off after the first 1M of the session \(1\.49M with rules and diff\) finds 1 of them\.$/);
  const panelText = select(page, "section", "panel").map((p) => p.textContent).join(" ");
  assert.match(panelText, /Cut to 200K of the session \(676K with rules and diff\): not run/);
  // The bars keep a visible column: the long part is its own line, and the grid gives the bar a minimum width.
  const template = readFileSync(new URL("../src/report-template.html", import.meta.url), "utf8");
  assert.match(template, /\.bars \{[^}]*grid-template-columns: minmax\(0, max-content\) minmax\(60px, 1fr\) auto/);
  assert.ok(select(page, "span", "bar-sub").some((el) => el.textContent === "(1.49M with rules and diff)"));
  // The strip overlay and the lost tag, after choosing the 1M cut.
  const button = select(page, "button").find((el) => el.dataset.arm === "1000000");
  assert.ok(button, "the 1M switch");
  button.dispatch("click");
  const all = select(page, "text").map((el) => el.textContent).join(" | ");
  assert.match(all, /Not read in the first 1M of the session/);
  assert.match(all, /\(1\.49M with rules and diff\)/);
  const tags = select(page, "span", "lostmark").map((el) => el.textContent);
  assert.ok(tags.includes("not found in the first 1M of the session (1.49M with rules and diff)"), tags.join(" | "));
});

test("the demo's headline and overlay keep the short form", () => {
  const one = findingFor("Never force-push");
  const two = findingFor("Run the tests");
  const input = reportInput([cutWith({ budget: 1_000_000, estimate: 1_157_000, rulesDiffTokens: 12_000, kept: [one.finding], lost: [two.finding] })]);
  input.results = { verified: [one, two], unverified: [] };
  const page = renderPage(buildHtml({ report: buildReport(input).json })).app;
  assert.match(select(page, "h1")[0].textContent, /A read cut off after the first 1M tokens finds 1 of them\.$/);
});

test("the Markdown per-cut lines name a cut's request when it is much larger", () => {
  const lost = findingFor("Run the tests").finding;
  const { markdown } = buildReport(reportInput([{ ...realCuts[1], lost: [lost] }, cutWith({ budget: 100_000, estimate: 110_000 })]));
  assert.match(markdown, /^- 200,000 of the session \(676,000 with rules and diff\) lost: /m);
  assert.match(markdown, /^- 100,000: no verified finding lost\./m);
});

test("the page's close ratio is in step with CLOSE_RATIO", () => {
  const template = readFileSync(new URL("../src/report-template.html", import.meta.url), "utf8");
  assert.ok(template.includes(`est > c.budget * ${CLOSE_RATIO}`));
});

for (const columns of [80, 50]) test(`on a ${columns}-column terminal a long cut label is shortened, never the running time`, () => {
  const out = { isTTY: true, columns, text: "", write(chunk) { this.text += chunk; } };
  const progress = createProgress({ stdout: out, env: { NO_COLOR: "1" }, now: () => 12_000, setTimer: () => null, clearTimer: () => {} });
  const cut = { kind: "audit", arm: 200_000, run: 1, runs: 1, estimate: 676_000, attempts: 5, labelWidth: 54 };
  progress({ phase: "start", ...cut, attempt: 2 });
  const last = out.text.split("\r").at(-1).replace(/\x1b\[2K/, "");
  assert.ok(last.length <= columns - 1, last);
  assert.match(last, /676K tokens +running 0m 00s/);
  assert.match(last, /…/);
  progress({ phase: "done", ...cut, attempt: 2, findings: 1 });
  const done = out.text.split("\r").at(-1).replace(/\x1b\[2K/, "");
  assert.match(done, /676K tokens +done in/);
});
