import test from "node:test";
import assert from "node:assert/strict";
import { buildNarrowingError, cutEventsToBudget, eventTokenOffset, packRequest } from "../src/pack.mjs";
import { byteLength, estimateTokens } from "../src/tokens.mjs";

function event(index, text, extra = {}) {
  return {
    id: `E${String(index).padStart(6, "0")}`,
    role: "user",
    kind: "text",
    text,
    source: "lead",
    file: "session.jsonl",
    recordIndex: index,
    ...extra,
  };
}

test("cutEventsToBudget keeps the longest prefix that fits", () => {
  const events = [event(1, "a".repeat(40)), event(2, "b".repeat(40)), event(3, "c".repeat(40))];
  // 40 ASCII bytes -> 13 estimated tokens each.
  const result = cutEventsToBudget(events, 26);
  assert.deepEqual(result.events, events.slice(0, 2));
  assert.equal(result.droppedEvents, 1);
  assert.equal(result.droppedBytes, 40);
});

test("cutEventsToBudget keeps whole events and never splits one", () => {
  const events = [event(1, "a".repeat(40)), event(2, "b".repeat(400)), event(3, "c".repeat(40))];
  const result = cutEventsToBudget(events, 50);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0], events[0]);
  assert.equal(result.events[0].text, "a".repeat(40));
  assert.equal(result.droppedEvents, 2);
  assert.equal(result.droppedBytes, 440);
});

test("cutEventsToBudget stops before an oversized first event", () => {
  const events = [event(1, "x".repeat(400))];
  const result = cutEventsToBudget(events, 5);
  assert.deepEqual(result.events, []);
  assert.equal(result.droppedEvents, 1);
  assert.equal(result.droppedBytes, 400);
});

test("cutEventsToBudget handles a zero budget and no events", () => {
  const events = [event(1, "hello")];
  assert.equal(cutEventsToBudget(events, 0).events.length, 0);
  assert.equal(cutEventsToBudget(events, 0).droppedEvents, 1);
  assert.deepEqual(cutEventsToBudget([], 100), { events: [], droppedEvents: 0, droppedBytes: 0 });
});

test("packRequest orders sections and formats events", () => {
  const events = [
    event(1, "hello", { role: "user" }),
    event(2, "npm test", { role: "tool", kind: "tool_call", tool: "bash", command: "npm test" }),
  ];
  const packed = packRequest({
    rules: [{ path: "AGENTS.md", text: "Always run tests." }],
    events,
    diff: "diff --git a/x b/x",
    pr: { title: "Add feature", body: "Closes #1" },
  });

  assert.equal(packed.messages.length, 2);
  assert.equal(packed.messages[0].role, "system");
  assert.equal(packed.messages[1].role, "user");

  const userText = packed.messages[1].content;
  const headings = ["## Repository rules", "## Pull request claims", "## Final diff", "## Session events"];
  const positions = headings.map((heading) => userText.indexOf(heading));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));

  assert.match(userText, /### AGENTS\.md/);
  assert.match(userText, /Always run tests\./);
  assert.match(userText, /Title: Add feature/);
  assert.match(userText, /Closes #1/);
  assert.match(userText, /\[E000001\] user: hello/);
  assert.match(userText, /\[E000002\] tool\/bash: npm test/);

  assert.deepEqual(Object.keys(packed.sections), [
    "repositoryRules",
    "pullRequestClaims",
    "finalDiff",
    "sessionEvents",
  ]);
  assert.equal(packed.includedEvents, 2);
  assert.equal(packed.droppedEvents, 0);
  assert.equal(packed.totalEvents, 2);
  assert.equal(packed.overLimit, false);
});

test("packRequest omits the PR and diff sections when they are empty", () => {
  const packed = packRequest({ rules: [], events: [] });
  const userText = packed.messages[1].content;
  assert.ok(userText.includes("## Repository rules"));
  assert.ok(userText.includes("## Session events"));
  assert.ok(!userText.includes("## Pull request claims"));
  assert.ok(!userText.includes("## Final diff"));
  assert.deepEqual(Object.keys(packed.sections), ["repositoryRules", "sessionEvents"]);
});

test("packRequest cuts events to the budget and reports the cut", () => {
  const events = [event(1, "a".repeat(40)), event(2, "b".repeat(40)), event(3, "c".repeat(40))];
  const packed = packRequest({ rules: [], events, budget: 26 });
  assert.equal(packed.includedEvents, 2);
  assert.equal(packed.droppedEvents, 1);
  assert.equal(packed.totalEvents, 3);
  assert.ok(packed.messages[1].content.includes("a".repeat(40)));
  assert.ok(!packed.messages[1].content.includes("c".repeat(40)));
});

test("packRequest estimates tokens from the packed bytes", () => {
  const packed = packRequest({ rules: [{ path: "R.md", text: "rule" }], events: [event(1, "hi")] });
  const bytes = byteLength(packed.messages[0].content) + byteLength(packed.messages[1].content);
  assert.equal(packed.estimate, Math.ceil((bytes * 5) / 16));
});

test("packRequest flags requests over the context limit", () => {
  const input = { rules: [], events: [event(1, "hello")], outputReserve: 50 };
  const { estimate } = packRequest(input);
  assert.equal(packRequest({ ...input, maxContext: estimate + 50 }).overLimit, false);
  assert.equal(packRequest({ ...input, maxContext: estimate + 49 }).overLimit, true);
});

test("buildNarrowingError reports the estimate, the limit and both narrowings", () => {
  const error = buildNarrowingError({
    estimate: 4200000,
    maxContext: 4000000,
    outputReserve: 65536,
    events: [event(1, "x"), event(2, "y")],
  });
  assert.ok(error instanceof Error);
  assert.equal(error.exitCode, 2);
  assert.match(error.message, /4,200,000/);
  assert.match(error.message, /4,000,000/);
  assert.match(error.message, /--window <base>\.\.<head>/);
  assert.match(error.message, /--lead-only/);
});

test("packRequest splits the estimate into events, rules, diff, PR text and instructions", () => {
  const packed = packRequest({
    rules: [{ path: "AGENTS.md", text: "Always run tests." }],
    events: [event(1, "hello"), event(2, "world")],
    diff: "+ added line",
    pr: { title: "Fix", body: "Fixes it." },
  });
  assert.equal(packed.eventsTokens, estimateTokens(packed.sections.sessionEvents));
  assert.equal(packed.rulesTokens, estimateTokens(packed.sections.repositoryRules));
  assert.equal(packed.diffTokens, estimateTokens(packed.sections.finalDiff));
  assert.equal(packed.prTokens, estimateTokens(packed.sections.pullRequestClaims));
  assert.ok(packed.instructionsTokens > 0);
  assert.equal(
    packed.eventsTokens + packed.rulesTokens + packed.diffTokens + packed.prTokens + packed.instructionsTokens,
    packed.estimate,
  );
  const bare = packRequest({ rules: [], events: [event(1, "hello")] });
  assert.equal(bare.diffTokens, 0);
  assert.equal(bare.prTokens, 0);
});

test("event offsets point at each event's line in the request", () => {
  const events = [event(1, "first"), event(2, "sécond, with a multibyte character"), event(3, "third", { tool: "bash" })];
  const packed = packRequest({ rules: [{ path: "AGENTS.md", text: "rule" }], events, diff: "+x" });
  const request = Buffer.from(packed.messages[0].content + packed.messages[1].content, "utf8");
  let previous = -1;
  for (const item of events) {
    const at = packed.eventByteOffsets.get(item.id);
    assert.equal(request.subarray(at, at + 9).toString("utf8"), `[${item.id}]`);
    assert.ok(at > previous);
    previous = at;
    assert.equal(eventTokenOffset(packed, item.id), estimateTokens(at));
  }
  assert.ok(eventTokenOffset(packed, "E000003") < packed.estimate);
  assert.equal(eventTokenOffset(packed, "E999999"), null);
});
