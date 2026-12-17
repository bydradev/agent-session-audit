import assert from "node:assert/strict";
import { test } from "node:test";
import { repairAmbiguous, repairsMalformedReason } from "../src/repair.mjs";

test("repair is skipped, not truncated, when its prompt would exceed the context", async () => {
  const events = [{ id: "E000001", text: "x".repeat(200) }];
  const unverified = [
    {
      finding: {
        type: "rule_break",
        severity: "major",
        rule: "r",
        evidence: [{ event_id: "E000002", quote: "q" }],
        missing_check: "",
        explanation: "e",
      },
      reasons: ["ambiguous"],
      ambiguities: [{ index: 0, event_id: "E000002", quote: "q", candidates: ["E000001"] }],
    },
  ];
  const result = await repairAmbiguous({
    unverified,
    events,
    callOptions: { apiKey: "unused" },
    maxContext: 10,
    outputReserve: 1,
  });
  assert.match(result.skipped, /context limit/);
  assert.deepEqual(result.results, []);
});

test("validates the repair shape", () => {
  assert.match(repairsMalformedReason({}), /repairs/);
  assert.match(repairsMalformedReason({ repairs: [{ finding_index: 0 }] }), /event_id or quote/);
  assert.equal(repairsMalformedReason({ repairs: [{ finding_index: 0, event_id: "E1", quote: "x" }] }), null);
});

