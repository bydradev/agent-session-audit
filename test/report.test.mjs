import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReport, summaryLine } from "../src/report.mjs";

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
