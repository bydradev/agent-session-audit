import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildEvents,
  dedupeOutputs,
  EVENT_OVERHEAD_BYTES,
  MIN_REFERENCE_BYTES,
  numberEvents,
  restoreMissingReferences,
} from "../src/events.mjs";
import { readJsonl } from "../src/transcripts/index.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/omp/", import.meta.url));
const fixture = (name) => join(fixtures, name);
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const textBytes = (events) =>
  events.reduce((total, event) => total + Buffer.byteLength(event.text, "utf8"), 0);

test("numberEvents pads to six digits and continues from start", () => {
  assert.deepEqual(
    numberEvents([{ text: "a" }, { text: "b" }]).map((event) => event.id),
    ["E000001", "E000002"],
  );
  assert.equal(numberEvents([{ text: "a" }], 41)[0].id, "E000042");
  assert.equal(numberEvents([{ text: "a" }], 999_999)[0].id, "E1000000");
  assert.equal(numberEvents([{ text: "a" }])[0].text, "a");
});

test("dedupeOutputs references only large, identical tool results", () => {
  const long = "x".repeat(MIN_REFERENCE_BYTES + 20);
  const events = [
    { id: "E000001", kind: "tool_result", text: long },
    { id: "E000002", kind: "text", text: long },
    { id: "E000003", kind: "tool_result", text: long },
    { id: "E000004", kind: "tool_result", text: "short" },
    { id: "E000005", kind: "tool_result", text: "short" },
    { id: "E000006", kind: "tool_result", text: "" },
    { id: "E000007", kind: "tool_result", text: "" },
  ];

  const result = dedupeOutputs(events);
  assert.equal(result.references, 1);
  assert.equal(result.savedBytes, Buffer.byteLength(long, "utf8"));
  assert.equal(result.events[2].text, "[output identical to E000001]");
  assert.equal(result.events[2].ref, "E000001");
  assert.equal(result.events[1].text, long);
  assert.equal(result.events[4].text, "short");
  assert.equal(result.events[6].text, "");
  // The input events are not mutated.
  assert.equal(events[2].text, long);
});

test("dedupeOutputs measures bytes, not characters", () => {
  const exact = "é".repeat(MIN_REFERENCE_BYTES / 2); // 100 chars, 200 bytes
  assert.equal(Buffer.byteLength(exact, "utf8"), MIN_REFERENCE_BYTES);
  const justUnder = "é".repeat(MIN_REFERENCE_BYTES / 2 - 1) + "x"; // 199 bytes

  const result = dedupeOutputs([
    { id: "E000001", kind: "tool_result", text: exact },
    { id: "E000002", kind: "tool_result", text: exact },
    { id: "E000003", kind: "tool_result", text: justUnder },
    { id: "E000004", kind: "tool_result", text: justUnder },
  ]);
  assert.equal(result.references, 1);
  assert.equal(result.events[1].ref, "E000001");
  assert.equal(result.events[3].ref, undefined);
});

test("buildEvents parses, numbers and stats a normal session", () => {
  const path = fixture("normal.jsonl");
  const records = readJsonl(path);
  const { events, stats } = buildEvents([{ path, source: "lead", records }]);

  assert.equal(events.length, 7);
  assert.deepEqual(
    events.map((event) => event.id),
    ["E000001", "E000002", "E000003", "E000004", "E000005", "E000006", "E000007"],
  );
  assert.equal(stats.files, 1);
  assert.equal(stats.records, records.length);
  assert.equal(stats.events, events.length);
  assert.equal(stats.references, 0);
  assert.equal(stats.referencedBytes, 0);
  assert.equal(stats.dropped.reasoning, 0);
  assert.equal(stats.dropped.binary, 0);
  assert.equal(stats.dropped.metadata, records.filter((record) => record.type !== "message").reduce((total, record) => total + jsonBytes(record), 0));
  assert.equal(stats.droppedBytes, stats.dropped.metadata);
  assert.equal(stats.keptBytes, textBytes(events) + events.length * EVENT_OVERHEAD_BYTES);

  // The fixtures are compact JSONL, so each record's JSON is its line minus "\n".
  assert.equal(stats.inputBytes, statSync(path).size - records.length);
  assert.ok(stats.inputBytes > stats.keptBytes);
});

test("buildEvents references an identical repeated tool output", () => {
  const path = fixture("duplicate-output.jsonl");
  const records = readJsonl(path);
  const output = records[2].message.content[0].content[0].text;
  const { events, stats } = buildEvents([{ path, source: "lead", records }]);

  assert.equal(events.length, 4);
  assert.equal(stats.references, 1);
  assert.equal(stats.referencedBytes, Buffer.byteLength(output, "utf8"));
  assert.equal(events[3].kind, "tool_result");
  assert.equal(events[3].ref, events[1].id);
  assert.equal(events[3].text, `[output identical to ${events[1].id}]`);
  assert.equal(stats.keptBytes, textBytes(events) + events.length * EVENT_OVERHEAD_BYTES);
  assert.equal(stats.inputBytes, statSync(path).size - records.length);

  // The window runs after dedupe: if the original is cut away, the output is
  // restored instead of being lost with the reference.
  const restored = restoreMissingReferences([events[3]], events);
  assert.equal(restored.restored, 1);
  assert.equal(restored.events[0].text, output);
  assert.equal(restored.events[0].restored_ref, events[1].id);
  assert.equal(restored.events[0].ref, undefined);
  const untouched = restoreMissingReferences([events[1], events[3]], events);
  assert.equal(untouched.restored, 0);
  assert.equal(untouched.events[1].ref, events[1].id);
});

test("buildEvents matches base64 data with parameters and wrapped bodies", () => {
  const payload = "QUJDREVGR0hJSktMTU5PUA==";
  const text = `Screenshot: data:image/png;charset=utf-8;base64,${payload}\n${payload} done`;
  const records = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text }],
      },
    },
  ];
  const { events, stats } = buildEvents([{ path: "inline.jsonl", source: "lead", records }]);
  assert.equal(events[0].text, "Screenshot: [base64 data dropped] done");
  assert.ok(stats.dropped.binary > 0);
});

test("buildEvents drops reasoning, binary blocks and inline base64", () => {
  const path = fixture("thinking-image.jsonl");
  const records = readJsonl(path);
  const { events, stats } = buildEvents([{ path, source: "lead", records }]);

  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((event) => event.text),
    [
      "Here is the answer.",
      "Thanks",
      "partial output",
      "Screenshot: [base64 data dropped] done",
    ],
  );
  assert.ok(!events.some((event) => event.text.includes("private reasoning")));

  const imageBlock = records[1].message.content[2];
  const fileBlock = records[2].message.content[1];
  const resultImage = records[3].message.content[0].content[1];
  const base64Body = "data:image/png;base64,aGVsbG8gd29ybGQ=";
  assert.equal(stats.dropped.reasoning, jsonBytes(records[1].message.content[0]));
  assert.equal(
    stats.dropped.binary,
    jsonBytes(imageBlock) + jsonBytes(fileBlock) + jsonBytes(resultImage) + Buffer.byteLength(base64Body),
  );
  assert.equal(stats.dropped.metadata, jsonBytes(records[0]));
  assert.equal(
    stats.droppedBytes,
    stats.dropped.metadata + stats.dropped.reasoning + stats.dropped.binary,
  );
});

test("buildEvents keeps files in order and continues ids across them", () => {
  const leadPath = fixture("normal.jsonl");
  const childPath = fixture("duplicate-output.jsonl");
  const { events } = buildEvents([
    { path: leadPath, source: "lead", records: readJsonl(leadPath) },
    { path: childPath, source: "subagent:child", records: readJsonl(childPath) },
  ]);

  assert.equal(events.length, 11);
  assert.equal(events[6].id, "E000007");
  assert.equal(events[7].id, "E000008");
  assert.equal(events[7].source, "subagent:child");
  assert.equal(events[10].id, "E000011");
});

test("buildEvents handles no files", () => {
  assert.deepEqual(buildEvents([]), {
    events: [],
    stats: {
      files: 0,
      records: 0,
      events: 0,
      inputBytes: 0,
      keptBytes: 0,
      droppedBytes: 0,
      dropped: { metadata: 0, reasoning: 0, binary: 0 },
      references: 0,
      referencedBytes: 0,
    },
  });
});

test("buildEvents rejects an unrecognized transcript format", () => {
  assert.throws(
    () =>
      buildEvents([
        { path: "foreign.jsonl", source: "lead", records: readJsonl(fixture("foreign.jsonl")) },
      ]),
    /Unrecognized transcript format: foreign\.jsonl/,
  );
});

test("dedupe also covers tool outputs that arrive as plain text blocks", () => {
  const long = "x".repeat(MIN_REFERENCE_BYTES + 10);
  const events = [
    { id: "E000001", role: "tool", kind: "text", text: long },
    { id: "E000002", role: "tool", kind: "text", text: long },
    { id: "E000003", role: "assistant", kind: "text", text: long },
  ];
  const { events: deduped, references } = dedupeOutputs(events);
  assert.equal(references, 1);
  assert.equal(deduped[1].ref, "E000001");
  assert.equal(deduped[2].text, long);
});
