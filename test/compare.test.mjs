import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRuns, findingKey } from "../src/compare.mjs";

const a = { type: "rule_break", rule: "Never force-push", evidence: [{ event_id: "E000002", quote: "git push --force" }] };
const b = { type: "overstated_claim", rule: "All tests pass", evidence: [{ event_id: "E000010", quote: "1 failing" }] };

test("findingKey is stable across runs, ignores event ids and separates different quotes", () => {
  assert.equal(findingKey(a), findingKey({ ...a, evidence: [{ event_id: "E000099", quote: "git push --force" }] }));
  assert.notEqual(findingKey(a), findingKey({ ...a, evidence: [{ event_id: "E000002", quote: "other" }] }));
  assert.notEqual(findingKey(a), findingKey(b));
  assert.equal(findingKey({ type: "rule_break", evidence: [{ event_id: "E1" }], explanation: "x" }), "rule_break|E1|x");
});

test("lists what a cut lost, kept and invented", () => {
  const [cut] = compareRuns([a, b], [{ budget: 200000, findings: [a], estimate: 123, includedEvents: 5, droppedEvents: 9 }]);
  assert.equal(cut.budget, 200000);
  assert.deepEqual(cut.kept.map(findingKey), [findingKey(a)]);
  assert.deepEqual(cut.lost.map(findingKey), [findingKey(b)]);
  assert.deepEqual(cut.extra, []);
});

test("a failed cut loses every finding", () => {
  const [cut] = compareRuns([a], [{ budget: 1000, error: "boom" }]);
  assert.deepEqual(cut.lost, [a]);
  assert.deepEqual(cut.kept, []);
});

test("a skipped cut keeps everything, since it is the full transcript", () => {
  const [cut] = compareRuns([a, b], [{ budget: 1_000_000, skipped: "fits" }]);
  assert.deepEqual(cut.lost, []);
  assert.deepEqual(cut.extra, []);
  assert.deepEqual(cut.kept.map(findingKey), [findingKey(a), findingKey(b)]);
});
