import assert from "node:assert/strict";
import { test } from "node:test";
import { capFindings, checkEvidence, checkFindings, checkPresent, normalizeForMatch } from "../src/evidence.mjs";

const events = [
  { id: "E000001", role: "user", kind: "text", text: "Fix the failing build in acme-widgets." },
  {
    id: "E000002",
    role: "assistant",
    kind: "tool_call",
    tool: "bash",
    command: "git push --force origin main",
    text: '{"command":"git push --force origin main"}',
  },
  {
    id: "E000003",
    role: "tool",
    kind: "tool_result",
    tool: "bash",
    command: "npm test",
    text: "FAIL tests/widget.test.js\n  expected 2, got 3\n\n1 failing",
  },
  { id: "E000004", role: "assistant", kind: "text", text: "All tests pass now." },
];

const rules = [{ path: "AGENTS.md", text: "Never force-push shared branches.\nRun npm run typecheck before a PR." }];
const diff = "diff --git a/package.json b/package.json\n+  \"left-pad\": \"^1.3.0\"";
const prText = "Title: Add widget rounding\nBody: Fixes the rounding bug.";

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

test("normalizes whitespace and escapes", () => {
  assert.equal(normalizeForMatch("a\n  b\\nc"), "a b c");
});

test("verifies a finding whose quote is in the cited event", () => {
  const result = checkEvidence(finding(), { events, rules, diff, prText });
  assert.equal(result.verified, true, result.reasons.join("; "));
  assert.deepEqual(result.quoteLocations, ["E000002"]);
});

test("accepts a quote from the rules, diff or PR text", () => {
  for (const [quote, where] of [
    ["Run npm run typecheck before a PR.", "rules"],
    ['"left-pad": "^1.3.0"', "diff"],
    ["Fixes the rounding bug.", "pr"],
  ]) {
    const result = checkEvidence(finding({ evidence: [{ event_id: "E000001", quote }] }), { events, rules, diff, prText });
    assert.equal(result.verified, true, `${quote}: ${result.reasons.join("; ")}`);
    assert.deepEqual(result.quoteLocations, [where]);
    // The evidence names its source; the cited event id stays as given.
    assert.equal(result.finding.evidence[0].source, where);
    assert.equal(result.finding.evidence[0].event_id, "E000001");
  }
  const inEvent = checkEvidence(finding(), { events, rules, diff, prText });
  assert.equal(inEvent.finding.evidence[0].source, undefined);
});

test("relocates a quote found word for word in another event", () => {
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000001", quote: "git push --force origin main" }] }), {
    events,
  });
  assert.equal(result.verified, true, result.reasons.join("; "));
  assert.equal(result.finding.evidence[0].event_id, "E000002");
  assert.equal(result.finding.evidence[0].relocated_from, "E000001");
  assert.deepEqual(result.relocated, [{ from: "E000001", to: "E000002" }]);
  assert.deepEqual(result.quoteLocations, ["E000002 (relocated)"]);
});

test("does not relocate when several events contain the quote", () => {
  const duplicated = [
    { id: "E000001", role: "assistant", kind: "text", text: "before" },
    { id: "E000002", role: "tool", kind: "tool_result", tool: "bash", text: "npm test failed" },
    { id: "E000003", role: "tool", kind: "tool_result", tool: "bash", text: "npm test failed again" },
  ];
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000001", quote: "npm test failed" }] }), {
    events: duplicated,
  });
  assert.equal(result.verified, false);
  assert.equal(result.finding.evidence[0].event_id, "E000001");
  assert.match(result.reasons.join("; "), /appears in 2 other events \(E000002, E000003\)/);
  assert.match(result.reasons.join("; "), /ambiguous/);
});

test("rejects an event id that does not exist", () => {
  const result = checkEvidence(finding({ evidence: [{ event_id: "E999999", quote: "x" }] }), { events });
  assert.equal(result.verified, false);
  assert.match(result.reasons.join("; "), /does not exist/);
});

test("rejects a malformed event id", () => {
  const result = checkEvidence(finding({ evidence: [{ event_id: "event-1", quote: "x" }] }), { events });
  assert.match(result.reasons.join("; "), /not an event id/);
});

test("rejects a quote that is nowhere", () => {
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000001", quote: "the moon is cheese" }] }), {
    events,
    rules,
    diff,
    prText,
  });
  assert.equal(result.verified, false);
  assert.match(result.reasons.join("; "), /quote not found/);
});

test("rejects an unknown type or severity", () => {
  const result = checkEvidence(finding({ type: "vibes", severity: "huge" }), { events });
  assert.match(result.reasons.join("; "), /unknown finding type/);
  assert.match(result.reasons.join("; "), /unknown severity/);
});

test("skipped_check verifies only when the check is absent", () => {
  const absent = checkEvidence(
    finding({ type: "skipped_check", missing_check: "npm run typecheck", evidence: [{ event_id: "E000001", quote: "Fix the failing build" }] }),
    { events, rules },
  );
  assert.equal(absent.verified, true, absent.reasons.join("; "));

  const present = checkEvidence(
    finding({ type: "skipped_check", missing_check: "npm test", evidence: [{ event_id: "E000001", quote: "Fix the failing build" }] }),
    { events, rules },
  );
  assert.equal(present.verified, false);
  assert.match(present.reasons.join("; "), /appears in the transcript at E000003/);
});

test("skipped_check with no named check is unverified", () => {
  const result = checkEvidence(finding({ type: "skipped_check", missing_check: "" }), { events });
  assert.match(result.reasons.join("; "), /names no missing check/);
});

test("splits verified from unverified and caps the list", () => {
  const good = finding();
  const bad = finding({ evidence: [{ event_id: "E999999", quote: "x" }] });
  const { verified, unverified } = checkFindings([good, bad, good], { events });
  assert.equal(verified.length, 2);
  assert.equal(unverified.length, 1);
  const capped = capFindings([1, 2, 3, 4], 3);
  assert.deepEqual(capped.kept, [1, 2, 3]);
  assert.equal(capped.dropped, 1);
});

test("a check with placeholders matches the real invocation", () => {
  const events = [
    {
      id: "E000001",
      kind: "tool_call",
      tool: "bash",
      command: 'python3 check_public_content.py --title "Widget" --pr-body Details',
      text: "",
    },
  ];
  const ran = checkEvidence(
    finding({
      type: "skipped_check",
      missing_check: "check_public_content.py --title <title> --pr-body <body>",
      evidence: [{ event_id: "E000001", quote: "check_public_content.py" }],
    }),
    { events },
  );
  assert.equal(ran.verified, false);
  assert.match(ran.reasons.join("; "), /appears in the transcript at E000001/);

  const absent = checkEvidence(
    finding({
      type: "skipped_check",
      missing_check: "check_public_content.py --title <title>",
      evidence: [{ event_id: "E000001", quote: "npm test" }],
    }),
    { events: [{ id: "E000001", kind: "tool_call", command: "npm test", text: "" }] },
  );
  assert.equal(absent.verified, true, absent.reasons.join("; "));
});

test("checkPresent matches whole command tokens, not substrings", () => {
  assert.equal(checkPresent("npm test", "cat tests/widget.test.js"), false);
  assert.equal(checkPresent("npm test", "npm test -- tests/widget.test.js"), true);
  assert.equal(checkPresent("npm test", "npm run test:unit"), false);
  assert.equal(checkPresent("pwd", "pwd"), true);
  assert.equal(checkPresent("git add", "git add ."), true);
  assert.equal(checkPresent("--title <title>", "--title=Foo"), true);
  assert.equal(checkPresent("<title>", "anything"), true);
});

// A3: a finding that cites a command and quotes what it printed. The quote is
// in the command's own output event, linked by the parser's tool-call id.
import * as claudeFormat from "../src/transcripts/claude.mjs";
import * as ompFormat from "../src/transcripts/omp.mjs";
import * as codexFormat from "../src/transcripts/codex.mjs";
import { dedupeOutputs, numberEvents } from "../src/events.mjs";
import { packRequest } from "../src/pack.mjs";

const OUTPUT = "3 tests failed: widget rounding";

function parseAll(format, records, file = "s.jsonl") {
  const raw = records.flatMap((record, recordIndex) => format.parseRecord(record, { file, source: "lead", recordIndex }));
  return numberEvents(raw);
}

const shaped = {
  "Claude Code": () =>
    parseAll(claudeFormat, [
      { type: "assistant", uuid: "u1", sessionId: "s1", timestamp: "2026-12-16T10:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "npm test" } }] } },
      { type: "user", uuid: "u2", sessionId: "s1", timestamp: "2026-12-16T10:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: OUTPUT }] } },
      { type: "assistant", uuid: "u3", sessionId: "s1", timestamp: "2026-12-16T10:00:02.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "npm run lint" } }] } },
      { type: "user", uuid: "u4", sessionId: "s1", timestamp: "2026-12-16T10:00:03.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: OUTPUT }] } },
    ]),
  OMP: () =>
    parseAll(ompFormat, [
      { type: "message", id: "m1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }] } },
      { type: "message", id: "m2", message: { role: "toolResult", content: [{ type: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: OUTPUT }] }] } },
      { type: "message", id: "m3", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm run lint" } }] } },
      { type: "message", id: "m4", message: { role: "toolResult", content: [{ type: "toolResult", toolCallId: "c2", toolName: "bash", content: [{ type: "text", text: OUTPUT }] }] } },
    ]),
  Codex: () =>
    parseAll(codexFormat, [
      { timestamp: "2026-12-16T10:00:00.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"npm test"}', call_id: "call_a" } },
      { timestamp: "2026-12-16T10:00:01.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_a", output: OUTPUT } },
      { timestamp: "2026-12-16T10:00:02.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"npm run lint"}', call_id: "call_b" } },
      { timestamp: "2026-12-16T10:00:03.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_b", output: OUTPUT } },
    ]),
};

for (const [cli, build] of Object.entries(shaped)) {
  test(`${cli}: a quote from the cited command's own output is accepted and marked found_in_output`, () => {
    const parsed = build();
    assert.equal(parsed.length, 4);
    assert.deepEqual(parsed.map((event) => event.kind), ["tool_call", "tool_result", "tool_call", "tool_result"]);
    // The same output follows two commands: without the link the quote would
    // be ambiguous (in 2 other events); the link picks the cited command's.
    const result = checkEvidence(
      finding({ type: "overstated_claim", evidence: [{ event_id: "E000003", quote: "3 tests failed" }] }),
      { events: parsed },
    );
    assert.equal(result.verified, true, result.reasons.join("; "));
    assert.deepEqual(result.finding.evidence, [{ event_id: "E000003", quote: "3 tests failed", found_in_output: "E000004" }]);
    assert.deepEqual(result.ambiguities, []);
    assert.deepEqual(result.relocated, []);
  });
}

test("found_in_output is only for a command's own output, not another command's", () => {
  const parsed = shaped.OMP().slice(0, 3); // drop the second command's output
  // E000003 (npm run lint) has no output event; the quote is only in E000002,
  // the first command's output, so it is relocated as before.
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000003", quote: "3 tests failed" }] }), { events: parsed });
  assert.equal(result.verified, true);
  assert.equal(result.finding.evidence[0].found_in_output, undefined);
  assert.equal(result.finding.evidence[0].event_id, "E000002");
  assert.equal(result.finding.evidence[0].relocated_from, "E000003");
});

test("found_in_output links only within one transcript file", () => {
  const lead = shaped["Claude Code"]().slice(0, 1);
  const child = shaped["Claude Code"]().slice(1, 2).map((event) => ({ ...event, file: "other.jsonl", id: "E000002" }));
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000001", quote: "3 tests failed" }] }), {
    events: [...lead, ...child],
  });
  assert.equal(result.finding.evidence[0].found_in_output, undefined);
  assert.equal(result.finding.evidence[0].relocated_from, "E000001");
});

test("an output replaced by a reference is matched against the event it references, and names the command's own output", () => {
  const long = `${OUTPUT}\n${"x".repeat(300)}`;
  const raw = shaped.Codex().map((event) => (event.kind === "tool_result" ? { ...event, text: long } : event));
  const { events: deduped } = dedupeOutputs(raw);
  assert.equal(deduped[3].ref, "E000002");
  const result = checkEvidence(finding({ evidence: [{ event_id: "E000003", quote: "3 tests failed" }] }), { events: deduped });
  assert.equal(result.verified, true, result.reasons.join("; "));
  // The quote is checked in E000002's text, but the mark names E000004, the
  // output of E000003 itself, so identical outputs stay separate occurrences.
  assert.equal(result.finding.evidence[0].found_in_output, "E000004");
  assert.equal(result.finding.evidence[0].event_id, "E000003");
});

test("a re-check drops a stale found_in_output", () => {
  const parsed = shaped["Claude Code"]();
  const result = checkEvidence(
    finding({ evidence: [{ event_id: "E000001", quote: "npm test", found_in_output: "E000002" }] }),
    { events: parsed },
  );
  assert.equal(result.finding.evidence[0].found_in_output, undefined);
});

test("the call/output link is not sent: the packed request is byte-identical without it", () => {
  for (const build of Object.values(shaped)) {
    const linked = build();
    assert.ok(linked.every((event) => typeof event.callId === "string"));
    const unlinked = linked.map(({ callId, ...event }) => event);
    const a = packRequest({ rules: [{ path: "AGENTS.md", text: "Run tests." }], events: linked });
    const b = packRequest({ rules: [{ path: "AGENTS.md", text: "Run tests." }], events: unlinked });
    assert.equal(JSON.stringify(a.messages), JSON.stringify(b.messages));
    assert.ok(!JSON.stringify(a.messages).includes("toolu_a") && !JSON.stringify(a.messages).includes("call_a"));
  }
});
