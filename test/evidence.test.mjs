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
