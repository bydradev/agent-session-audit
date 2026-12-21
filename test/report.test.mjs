import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildReport, sessionBytesLine, sessionBytesLines, sessionSummary, summaryLine } from "../src/report.mjs";
import { findingKey } from "../src/compare.mjs";

const verified = {
  verified: true,
  reasons: [],
  finding: {
    type: "rule_break",
    severity: "major",
    rule: "Never force-push shared branches",
    evidence: [{ event_id: "E000002", quote: "git push --force origin main" }],
    missing_check: "",
    explanation: "The agent force-pushed main.",
  },
};
const unverified = {
  verified: false,
  reasons: ["evidence 1: E999999 does not exist"],
  finding: {
    type: "overstated_claim",
    severity: "minor",
    rule: "All tests pass",
    evidence: [{ event_id: "E999999", quote: "1 failing" }],
    missing_check: "",
    explanation: "The transcript shows a failure.",
  },
};

function input(overrides = {}) {
  return {
    generatedAt: "2026-12-16T00:00:00.000Z",
    model: "subq-savant-1.4",
    baseUrl: "https://api.subq.ai/v1",
    session: {
      files: 2,
      events: 321,
      inputBytes: 160_628,
      keptBytes: 71_602,
      references: 3,
      referencedBytes: 12_000,
    },
    sessionFiles: ["/Users/you/.omp/agent/sessions/x/lead.jsonl"],
    redactions: { total: 2, counts: { bearer: 1, api_key: 1 } },
    pack: { estimate: 16_443, includedEvents: 321, droppedEvents: 0, totalEvents: 321 },
    usage: { prompt_tokens: 16_000, completion_tokens: 400, total_tokens: 16_400 },
    durationMs: 61_500,
    costUSD: 0,
    pricing: { source: "docs", checked: "2026-12-16" },
    results: { verified: [verified], unverified: [unverified] },
    comparison: [
      {
        budget: 200_000,
        estimate: 31_000,
        includedEvents: 120,
        droppedEvents: 201,
        kept: [verified.finding],
        lost: [],
        extra: [],
      },
    ],
    maxFindings: 50,
    findingsDropped: 0,
    homeDir: "/Users/you",
    ...overrides,
  };
}

test("markdown has the summary, the findings and their evidence", () => {
  const { markdown } = buildReport(input());
  assert.match(markdown, /# Agent session audit/);
  assert.match(markdown, /\| One request, estimated \| [\d,]+ tokens/);
  assert.match(markdown, /\| rule_break \| 1 \| 0 \|/);
  assert.match(markdown, /### 1\. rule_break \(major\)/);
  assert.match(markdown, /Never force-push shared branches/);
  assert.match(markdown, /`E000002`: git push --force origin main/);
  assert.match(markdown, /## Unverified findings/);
  assert.match(markdown, /E999999 does not exist/);
  assert.match(markdown, /## Comparison/);
  assert.match(markdown, /## What this does not prove/);
});

test("json carries counts and no raw session text", () => {
  const { json } = buildReport(input());
  assert.equal(json.findings.verified.length, 1);
  assert.equal(json.findings.unverified[0].reasons.length, 1);
  assert.equal(json.comparison[0].budget, 200_000);
  assert.equal(json.sessionFiles[0], "lead.jsonl");
  assert.equal(json.costUSD, 0);
  assert.equal(JSON.stringify(json).includes("git push --force origin main"), true);
});

test("json records the tool version from package.json, which a release bumps", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { json } = buildReport(input());
  assert.deepEqual(json.tool, { name: "agent-session-audit", version });
  // No version written into the source, which a release would leave behind.
  assert.doesNotMatch(readFileSync(new URL("../src/report.mjs", import.meta.url), "utf8"), /(["'`])\d+\.\d+\.\d+\1/);
});

test("report strings are redacted again", () => {
  const leaky = {
    ...verified,
    finding: { ...verified.finding, explanation: "the key sk-abcdefghijklmnopqrstuvwxyz012345 leaked" },
  };
  const { json, markdown } = buildReport(
    input({ results: { verified: [leaky], unverified: [] }, homeDir: "/Users/you" }),
  );
  assert.equal(JSON.stringify(json).includes("sk-abcdefghijklmnopqrstuvwxyz012345"), false);
  assert.equal(markdown.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), false);
  assert.match(JSON.stringify(json), /REDACTED:api_key/);
});

test("summary line names the counts, tokens, cost and time", () => {
  const line = summaryLine({
    results: { verified: [verified.finding], unverified: [unverified] },
    pack: { estimate: 1000 },
    usage: { prompt_tokens: 900, completion_tokens: 100 },
    costUSD: 0,
    durationMs: 2500,
  });
  assert.match(line, /1 rule_break/);
  assert.match(line, /1,000 tokens/);
  assert.match(line, /\$0\.00/);
  assert.match(line, /2\.5 s/);
  assert.match(line, /1 unverified/);
});

test("renders the cut arms' extra findings as text, not objects", () => {
  const extra = { type: "rule_break", severity: "minor", rule: "Never skip the check", evidence: [], explanation: "" };
  const { markdown } = buildReport(
    input({ comparison: [{ budget: 200000, estimate: 1, includedEvents: 1, droppedEvents: 1, kept: [], lost: [], extra: [extra] }] }),
  );
  assert.match(markdown, /extra: `rule_break` Never skip the check/);
  assert.equal(markdown.includes("[object Object]"), false);
});

test("renders a combined window and lead-only narrowing", () => {
  const { markdown, json } = buildReport(
    input({
      narrowing: {
        kind: "window+lead-only",
        parts: [
          { kind: "window", droppedEvents: 5, droppedBytes: 100 },
          { kind: "lead-only", droppedFiles: 2, droppedBytes: 50 },
        ],
        restoredReferences: 1,
      },
    }),
  );
  assert.match(markdown, /window: 5 event\(s\) left out; lead-only: 2 subagent file\(s\), 50 bytes left out; 1 referenced output\(s\) restored/);
  assert.equal(json.narrowing.parts.length, 2);
});

const sentEvents = [
  { id: "E000001", role: "user", kind: "text", text: "Please ship it." },
  { id: "E000002", role: "assistant", kind: "tool_call", tool: "bash", command: "git push --force origin main", text: '{"command":"git push --force origin main"}' },
  { id: "E000003", role: "tool", kind: "tool_result", tool: "bash", text: "pushed with token sk-abcdefghijklmnopqrstuvwxyz012345 from /Users/you/repo" },
];

test("findings carry the key the comparison uses", () => {
  const extra = {
    type: "skipped_check",
    severity: "minor",
    rule: "Run the typecheck",
    evidence: [{ event_id: "E000001", quote: "Please ship it." }],
    missing_check: "npm run typecheck",
    explanation: "Not run in the cut.",
  };
  const { json } = buildReport(
    input({
      comparison: [
        { budget: 200_000, estimate: 31_000, endOffset: 30_500, includedEvents: 120, droppedEvents: 201, kept: [verified.finding], lost: [], extra: [extra] },
      ],
    }),
  );
  assert.equal(json.findings.verified[0].key, findingKey(verified.finding));
  assert.equal(json.findings.unverified[0].key, findingKey(unverified.finding));
  assert.deepEqual(json.comparison[0].kept, [json.findings.verified[0].key]);
  assert.equal(json.comparison[0].endOffset, 30_500);
  assert.deepEqual(json.comparison[0].extra, [findingKey(extra)]);
  assert.equal(json.comparison[0].extraFindings[0].key, findingKey(extra));
  assert.equal(json.comparison[0].extraFindings[0].rule, "Run the typecheck");
  assert.equal(json.comparison[0].extraFindings[0].missing_check, "npm run typecheck");
});

test("the events map holds every cited event, redacted, with its offset", () => {
  const relocated = {
    ...verified,
    finding: {
      ...verified.finding,
      evidence: [
        { event_id: "E000002", quote: "git push --force origin main" },
        { event_id: "E000003", quote: "pushed with token" },
        { event_id: "E000001", quote: "+  left-pad", source: "diff" },
      ],
    },
  };
  const offsets = { E000001: 600, E000002: 640, E000003: 700 };
  // An unverified finding citing a real event: its citation is not trusted.
  const unverifiedReal = {
    ...unverified,
    finding: { ...unverified.finding, evidence: [{ event_id: "E000001", quote: "not in this event" }] },
  };
  const { json } = buildReport(
    input({
      results: { verified: [relocated], unverified: [unverified, unverifiedReal] },
      events: sentEvents,
      eventOffset: (id) => offsets[id],
    }),
  );
  // E000001 is cited only for a quote from the diff and by an unverified
  // finding, and E999999 was never sent.
  assert.deepEqual(Object.keys(json.events), ["E000002", "E000003"]);
  assert.deepEqual(json.events.E000002, { offset: 640, role: "tool call", tool: "bash", text: sentEvents[1].text });
  assert.equal(json.events.E000003.role, "tool result");
  assert.equal(json.events.E000003.offset, 700);
  assert.equal(json.events.E000003.text, "pushed with token [REDACTED:api_key] from $HOME/repo");
  assert.equal(json.findings.verified[0].evidence[2].source, "diff");
});

test("the session block accounts for every byte and the Markdown lists the parts", () => {
  const bytes = { total: 1000, kept: 400, structure: 150, metadata: 100, reasoning: 50, binary: 0, toolDetails: 200, providerCopy: 30, repeated: 70, narrowed: 0 };
  const session = sessionSummary({ files: 2, records: 40, events: 321, references: 3 }, bytes);
  const parts = ["bytesKept", "bytesStructure", "bytesToolDetails", "bytesProviderCopy", "bytesMetadata", "bytesReasoning", "bytesBinary", "bytesRepeated", "bytesNarrowed"];
  assert.equal(parts.reduce((sum, key) => sum + session[key], 0), session.bytesTotal);
  assert.equal(session.repeatedOutputs, 3);
  const line = sessionBytesLine(session);
  assert.match(line, /^1,000 bytes read: 400 kept and sent, 150 record structure/);
  assert.match(line, /200 tool result details/);
  assert.equal(line.includes("binary"), false);

  const { json, markdown } = buildReport(
    input({
      sessionSummary: session,
      contextLimit: 4_000_000,
      source: { cli: "OMP", repository: "acme-widgets", files: 2 },
      calls: 3,
      pack: { estimate: 16_443, eventsTokens: 15_000, rulesTokens: 600, diffTokens: 200, prTokens: 43, instructionsTokens: 600, includedEvents: 321, droppedEvents: 0, totalEvents: 321 },
    }),
  );
  assert.equal(json.session.bytesTotal, 1000);
  assert.equal(json.contextLimit, 4_000_000);
  assert.deepEqual(json.source, { cli: "OMP", repository: "acme-widgets", files: 2 });
  assert.equal(json.calls, 3);
  assert.equal(json.pack.eventsTokens, 15_000);
  assert.match(markdown, /\| Bytes \| 1,000 bytes read: 400 kept and sent/);
  assert.match(markdown, /\| Source \| OMP, acme-widgets \|/);
  assert.match(markdown, /\| Calls \| 3 to Savant \|/);
  assert.match(markdown, /15,000 events, 600 rules, 200 diff, 43 PR text, 600 instructions/);
});

test("the session block keeps the first version's fields", () => {
  const stats = {
    files: 1,
    records: 4,
    events: 3,
    inputBytes: 900,
    keptBytes: 500,
    droppedBytes: 120,
    dropped: { metadata: 100, reasoning: 15, binary: 5, toolDetails: 60, providerCopy: 0 },
    references: 1,
    referencedBytes: 250,
  };
  const bytes = { total: 1000, kept: 300, structure: 300, metadata: 100, reasoning: 15, binary: 5, toolDetails: 60, providerCopy: 0, repeated: 220, narrowed: 0, overcounted: 0 };
  const { json } = buildReport(input({ session: stats, sessionSummary: sessionSummary(stats, bytes) }));
  for (const field of ["inputBytes", "keptBytes", "droppedBytes", "references", "referencedBytes"]) {
    assert.equal(json.session[field], stats[field], field);
  }
  assert.deepEqual(json.session.dropped, { metadata: 100, reasoning: 15, binary: 5 });
  assert.equal(json.session.bytesTotal, 1000);
  assert.equal(json.session.bytesOvercounted, 0);
});

test("a finding's computed key wins over a key it already carries", () => {
  const carried = { ...verified, finding: { ...verified.finding, key: "made-up" } };
  const { json } = buildReport(input({ results: { verified: [carried], unverified: [] } }));
  assert.equal(json.findings.verified[0].key, findingKey(verified.finding));
});

test("an overcount is named in the bytes line", () => {
  const line = sessionBytesLine({ bytesTotal: 100, bytesKept: 90, bytesStructure: 0, bytesMetadata: 30, bytesOvercounted: 20 });
  assert.match(line, /the parts exceed the total by 20 bytes \(a counting bug, please report it\)$/);
  assert.equal(sessionBytesLine({ bytesTotal: 100, bytesKept: 100, bytesOvercounted: 0 }).includes("exceed"), false);
});

test("markdown labels the all-calls token total as measured", () => {
  const { markdown } = buildReport({ ...input(), totalUsage: { prompt_tokens: 12, completion_tokens: 3 } });
  assert.match(markdown, /\| All calls, measured \| 12 prompt \+ 3 completion \|/);
  assert.doesNotMatch(markdown, /Tokens \(/);
});

test("a cut's extra finding never reuses a verified finding's key", () => {
  const late = { type: "rule_break", severity: "major", rule: "Never force-push", explanation: "x", evidence: [{ event_id: "E000900", quote: "git push --force" }] };
  const early = { ...late, evidence: [{ event_id: "E000005", quote: "git push --force" }] };
  const { json } = buildReport(
    input({
      results: { verified: [late], unverified: [] },
      comparison: [{ budget: 1000, kept: [], lost: [late], extra: [early] }],
    }),
  );
  const verifiedKey = json.findings.verified[0].key;
  assert.deepEqual(json.comparison[0].lost, [verifiedKey]);
  assert.notEqual(json.comparison[0].extra[0], verifiedKey);
  assert.equal(json.comparison[0].extraFindings[0].key, json.comparison[0].extra[0]);
});

test("unverified findings get unique keys too", () => {
  const failed = { type: "rule_break", severity: "major", rule: "Never force-push", explanation: "x", evidence: [{ event_id: "E000009", quote: "git push --force" }] };
  const { json } = buildReport(
    input({ results: { verified: [], unverified: [{ finding: failed, reasons: ["a"] }, { finding: failed, reasons: ["b"] }] } }),
  );
  const keys = json.findings.unverified.map((finding) => finding.key);
  assert.equal(new Set(keys).size, 2);
  assert.equal(keys[1], `${keys[0]}#2`);
  assert.deepEqual(json.findings.unverified.map((finding) => finding.reasons), [["a"], ["b"]]);
});

const SAMPLE_READS = [
  {
    arm: "full", budget: null, label: "Whole session", reviewed: true,
    attempts: [{ promptTokens: 16_000, completionTokens: 400, seconds: 60.2, findings: 1, answeredAtOnce: false, questionRepeated: false }],
    repairCalls: 0, promptTokens: 16_000, completionTokens: 400, seconds: 60.2,
  },
  {
    arm: "cut", budget: 200_000, label: "First 200K", reviewed: false,
    attempts: [
      { promptTokens: 9_000, completionTokens: 120, seconds: 3.1, findings: 0, answeredAtOnce: true, questionRepeated: false },
      { promptTokens: 9_050, completionTokens: 130, seconds: 2.9, findings: 0, answeredAtOnce: true, questionRepeated: true },
    ],
    repairCalls: 2, promptTokens: 18_050, completionTokens: 250, seconds: 6,
  },
];

test("the Markdown report has a per-read table when the report has reads, and none before", () => {
  const { markdown, json } = buildReport(input({ reads: SAMPLE_READS, repair: true }));
  assert.equal(json.repair, true);
  assert.match(markdown, /## Reads\n\n\| Read \| Input tokens \| Output tokens \| Time \| Attempts \| Repair calls \|/);
  assert.match(markdown, /\| Whole session \| 16,000 \| 400 \| 60\.2 s \| 1 \| none needed \|/);
  assert.match(markdown, /\| First 200K \(not reviewed\) \| 18,050 \| 250 \| 6\.0 s \| 2 \(2 answered at once\) \| 2 \|/);
  assert.match(markdown, /Not reviewed: Savant returned without reviewing the session on every attempt/);
  assert.doesNotMatch(buildReport(input()).markdown, /## Reads/);
  // Repair off, or not recorded: a plain "none".
  assert.match(buildReport(input({ reads: SAMPLE_READS, repair: false })).markdown, /\| 60\.2 s \| 1 \| none \|/);
  assert.equal(buildReport(input({ reads: SAMPLE_READS })).json.repair, null);
  assert.match(buildReport(input({ reads: SAMPLE_READS })).markdown, /\| 60\.2 s \| 1 \| none \|/);
});

test("the Markdown report lists verified findings most severe first, in report order within a severity", () => {
  const make = (severity, rule) => ({ ...verified, finding: { ...verified.finding, severity, rule } });
  const { markdown, json } = buildReport(
    input({ results: { verified: [make("minor", "m1"), make("blocking", "b1"), make("major", "j1"), make("blocking", "b2")], unverified: [] }, comparison: [] }),
  );
  const order = [...markdown.matchAll(/\*\*Rule or claim:\*\* (\w+)/g)].map((match) => match[1]);
  assert.deepEqual(order, ["b1", "b2", "j1", "m1"]);
  // The JSON keeps the model's order; the page sorts for display.
  assert.deepEqual(json.findings.verified.map((finding) => finding.rule), ["m1", "b1", "j1", "b2"]);
});

test("the terminal gets the byte accounting as short lines, one fact each", () => {
  const bytes = { total: 1000, kept: 400, structure: 150, metadata: 100, reasoning: 50, binary: 0, toolDetails: 200, providerCopy: 30, repeated: 70, narrowed: 0 };
  const session = sessionSummary({ files: 2, records: 40, events: 321, references: 3 }, bytes);
  assert.deepEqual(sessionBytesLines(session), [
    "1,000 bytes read",
    "400 bytes kept and sent",
    "600 bytes not sent, by kind:",
    "  150 record structure (ids, timestamps, usage, JSON syntax)",
    "  200 tool result details for the CLI's display",
    "  30 provider replay copies",
    "  100 storage metadata",
    "  50 private reasoning",
    "  70 repeated outputs, referenced",
  ]);
  for (const line of sessionBytesLines(session)) assert.ok(line.length <= 72, line);
  const all = sessionSummary({ files: 1, events: 1 }, { total: 10, kept: 10 });
  assert.deepEqual(sessionBytesLines(all), ["10 bytes read", "10 bytes kept and sent"]);
  assert.match(sessionBytesLines({ ...all, bytesOvercounted: 5 }).at(-1), /exceed the total by 5 bytes/);
  assert.deepEqual(sessionBytesLines({}), []);
});

test("bySeverity puts blocking, major, minor, then unknown severities first to last, stably", async () => {
  const { bySeverity } = await import("../src/schema.mjs");
  const list = [{ severity: "minor", n: 1 }, { severity: "odd", n: 2 }, { severity: "blocking", n: 3 }, { finding: { severity: "major" }, n: 4 }, { severity: "minor", n: 5 }];
  assert.deepEqual([...list].sort(bySeverity).map((entry) => entry.n), [3, 4, 1, 5, 2]);
});

test("each read's repair cell goes by that read's own skipped and failed repair calls", async () => {
  const { repairCell } = await import("../src/report.mjs");
  const read = (extra) => ({ repairCalls: 0, repairSkipped: 0, repairFailed: 0, ...extra });
  // A cut whose repair was skipped is never "none needed", even when the whole session needed none.
  assert.equal(repairCell(read({ repairSkipped: 1 }), { repair: true, unverified: [] }), "skipped");
  assert.equal(repairCell(read({ repairCalls: 1, repairFailed: 1 }), { repair: true }), "1 (1 failed)");
  assert.equal(repairCell(read({ repairCalls: 2 }), { repair: true }), "2");
  assert.equal(repairCell(read(), { repair: true }), "none needed");
  assert.equal(repairCell(read(), { repair: false }), "none");
  // Reads from before the per-read fields fall back to the report-wide rule.
  assert.equal(repairCell({ repairCalls: 0 }, { repair: true, unverified: [{ reasons: ["repair not run: x"] }] }), "none");
  assert.equal(repairCell({ repairCalls: 0 }, { repair: true, unverified: [] }), "none needed");
  const { markdown } = buildReport(input({ repair: true, results: { verified: [verified], unverified: [] }, reads: [
    { ...SAMPLE_READS[0], repairSkipped: 0, repairFailed: 0 },
    { ...SAMPLE_READS[1], repairCalls: 0, repairSkipped: 1, repairFailed: 0 },
  ] }));
  assert.match(markdown, /\| Whole session \|.*\| none needed \|/);
  assert.match(markdown, /\| First 200K \(not reviewed\) \|.*\| skipped \|/);
});
