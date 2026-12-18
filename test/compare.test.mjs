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

// The live case: both runs find one force-push, but quote its lines in a different order.
const push = {
  type: "rule_break",
  rule: "Never force-push shared branches.",
  evidence: [
    { event_id: "E001705", quote: "git push --force origin main" },
    { event_id: "E001704", quote: "I am force-pushing main to get past the rejected update." },
  ],
};
const pushCut = { ...push, rule: "Never force-push  shared\nbranches.", evidence: [push.evidence[1], push.evidence[0]] };

test("same type and rule with a shared cited event is kept, not lost and extra", () => {
  assert.notEqual(findingKey(push), findingKey(pushCut), "the keys differ: the first quotes differ");
  const [cut] = compareRuns([push], [{ budget: 1_000_000, findings: [pushCut] }]);
  assert.deepEqual(cut.kept, [push]);
  assert.deepEqual(cut.lost, []);
  assert.deepEqual(cut.extra, []);
});

test("two breaks of one rule that share no event stay two findings", () => {
  const other = { ...push, evidence: [{ event_id: "E009000", quote: "git push -f origin release" }] };
  const [cut] = compareRuns([push], [{ budget: 200_000, findings: [other] }]);
  assert.deepEqual(cut.kept, []);
  assert.deepEqual(cut.lost, [push]);
  assert.deepEqual(cut.extra, [other]);
});

test("a shared event with a different type or rule is not a match", () => {
  const claim = { ...pushCut, type: "overstated_claim" };
  const rule = { ...pushCut, rule: "Ask before rewriting history." };
  const [cut] = compareRuns([push], [{ budget: 200_000, findings: [claim, rule] }]);
  assert.deepEqual(cut.kept, []);
  assert.deepEqual(cut.extra, [claim, rule]);
});

test("rule, diff and PR quotes do not count as a shared event", () => {
  const check = {
    type: "skipped_check",
    rule: "Run npm run typecheck before opening a pull request.",
    evidence: [{ event_id: "E000001", quote: "Run npm run typecheck before opening a pull request.", source: "rules" }],
  };
  const fromDiff = { ...check, evidence: [{ event_id: "E000001", quote: "+ tsc", source: "diff" }] };
  const [cut] = compareRuns([check], [{ budget: 200_000, findings: [fromDiff] }]);
  assert.deepEqual(cut.kept, []);
  assert.deepEqual(cut.lost, [check]);
  assert.deepEqual(cut.extra, [fromDiff]);
  // A real shared session event still matches alongside such quotes.
  const both = { ...fromDiff, evidence: [...fromDiff.evidence, { event_id: "E000500", quote: "gh pr create" }] };
  const withEvent = { ...check, evidence: [{ event_id: "E000500", quote: "gh pr create --title" }] };
  assert.deepEqual(compareRuns([withEvent], [{ budget: 200_000, findings: [both] }])[0].kept, [withEvent]);
});

test("matching is one to one and in order", () => {
  const first = { ...push, evidence: [{ event_id: "E001705", quote: "git push --force origin main" }] };
  const second = { ...push, evidence: [{ event_id: "E001705", quote: "Everything up-to-date after the force push" }] };
  const [cut] = compareRuns([first, second], [{ budget: 1_000_000, findings: [pushCut] }]);
  assert.deepEqual(cut.kept, [first]);
  assert.deepEqual(cut.lost, [second]);
  assert.deepEqual(cut.extra, []);
});

test("an exact key match is taken before a shared-event match", () => {
  const ev = (id, quote) => ({ ...push, evidence: [{ event_id: id, quote }] });
  const a = ev("E000100", "quote a");
  const b = ev("E000200", "quote b");
  // x has b's key but cites a's event; y shares only a's event.
  const x = ev("E000100", "quote b");
  const y = ev("E000100", "quote y");
  const [cut] = compareRuns([a, b], [{ budget: 1_000_000, findings: [x, y] }]);
  // Pairing by shared event first would take a with x and leave b lost, y extra.
  assert.deepEqual(cut.kept, [a, b]);
  assert.deepEqual(cut.lost, []);
  assert.deepEqual(cut.extra, []);
});
