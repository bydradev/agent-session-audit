import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  accountBytes,
  buildEvents,
  dedupeOutputs,
  EVENT_OVERHEAD_BYTES,
  MIN_REFERENCE_BYTES,
  narrowBytes,
  numberEvents,
  restoreMissingReferences,
} from "../src/events.mjs";
import { readJsonl, readTranscript } from "../src/transcripts/index.mjs";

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
    jsonBytes(imageBlock) +
      jsonBytes(fileBlock) +
      jsonBytes(resultImage) +
      Buffer.byteLength(base64Body) -
      Buffer.byteLength("[base64 data dropped]"),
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
      dropped: { metadata: 0, reasoning: 0, binary: 0, toolDetails: 0, providerCopy: 0 },
      references: 0,
      referencedBytes: 0,
      bytes: {
        total: 0,
        kept: 0,
        metadata: 0,
        reasoning: 0,
        binary: 0,
        toolDetails: 0,
        providerCopy: 0,
        repeated: 0,
        narrowed: 0,
        structure: 0,
        overcounted: 0,
      },
    },
  });
});

// Every transcript fixture that parses, per format.
const byteFixtures = [
  "omp/normal.jsonl",
  "omp/duplicate-output.jsonl",
  "omp/thinking-image.jsonl",
  "omp/discovery/2026-12-16T10-00-00_sess_parent.jsonl",
  "omp/discovery/sess_parent/2026-12-16T10-01-00_sess_child.jsonl",
  "omp/discovery/sess_parent/sub/2026-12-16T10-02-00_sess_grandchild.jsonl",
  "claude/normal.jsonl",
  "claude/thinking.jsonl",
  "claude/discovery/11111111-1111-4111-8111-111111111111.jsonl",
  "claude/discovery/sidechain-bbbbbbbb.jsonl",
  "claude/discovery/11111111-1111-4111-8111-111111111111/subagents/agent-abcdef0123456789a.jsonl",
  "codex/normal.jsonl",
  "codex/child.jsonl",
  "codex/custom-tools.jsonl",
];

const sumParts = (bytes) =>
  bytes.kept +
  bytes.structure +
  bytes.metadata +
  bytes.reasoning +
  bytes.binary +
  bytes.toolDetails +
  bytes.providerCopy +
  bytes.repeated +
  bytes.narrowed;

for (const name of byteFixtures) {
  test(`every byte of ${name} is accounted for`, () => {
    const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
    const { records, bytes } = readTranscript(path);
    const { events, stats } = buildEvents([{ path, source: "lead", records, bytes }]);
    assert.equal(stats.bytes.total, statSync(path).size);
    assert.equal(sumParts(stats.bytes), stats.bytes.total);
    assert.equal(stats.bytes.kept, textBytes(events));
    const markers = events.filter((event) => event.ref).reduce((sum, event) => sum + Buffer.byteLength(event.text, "utf8"), 0);
    assert.equal(stats.bytes.repeated, stats.referencedBytes - markers);
    assert.ok(stats.bytes.structure >= 0, `structure is ${stats.bytes.structure}`);
    assert.equal(stats.bytes.overcounted, 0);
    for (const category of ["metadata", "reasoning", "binary", "toolDetails", "providerCopy"]) {
      assert.equal(stats.bytes[category], stats.dropped[category]);
    }
  });
}

test("OMP tool details and provider replay copies are named, not lost", () => {
  const records = [
    { type: "session", version: 3, id: "s1" },
    {
      type: "message",
      id: "m1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Running it." }],
        providerPayload: {
          type: "history",
          items: [
            { type: "reasoning", encrypted_content: "opaque-reasoning-blob" },
            { type: "message", content: "Running it." },
          ],
        },
      },
    },
    {
      type: "message",
      id: "m2",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        details: { trace: { script: "npm test", status: 0 }, wallTimeMs: 12 },
      },
    },
  ];
  const text = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const bytes = Buffer.byteLength(text, "utf8");
  const { stats } = buildEvents([{ path: "s.jsonl", source: "lead", records, bytes }]);
  const reasoningItem = records[1].message.providerPayload.items[0];
  assert.equal(stats.bytes.total, bytes);
  assert.equal(stats.bytes.toolDetails, jsonBytes(records[2].message.details));
  assert.equal(stats.bytes.reasoning, jsonBytes(reasoningItem));
  assert.equal(stats.bytes.providerCopy, jsonBytes(records[1].message.providerPayload) - jsonBytes(reasoningItem));
  assert.equal(stats.bytes.metadata, jsonBytes(records[0]));
  assert.equal(stats.bytes.kept, Buffer.byteLength("Running it.ok", "utf8"));
  assert.equal(sumParts(stats.bytes), bytes);
  assert.ok(stats.bytes.structure > 0);
});

test("Claude toolUseResult copies count as tool details", () => {
  const records = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
      toolUseResult: { stdout: "done", stderr: "", interrupted: false },
    },
  ];
  const bytes = jsonBytes(records[0]) + 1;
  const { stats } = buildEvents([{ path: "c.jsonl", source: "lead", records, bytes }]);
  assert.equal(stats.bytes.toolDetails, jsonBytes(records[0].toolUseResult));
  assert.equal(sumParts(stats.bytes), bytes);
});

test("many short data URIs are counted once: binary is what the marker replaced", () => {
  // 40 short URIs in one small record: counting the payload as binary and the
  // marker as kept text would push the structure part below zero.
  const uri = "data:image/png;base64,QUJDREVGR0hJSktM";
  const text = Array.from({ length: 40 }, () => uri).join(" ");
  const records = [{ type: "message", message: { role: "user", content: text } }];
  const bytes = jsonBytes(records[0]) + 1;
  const { events, stats } = buildEvents([{ path: "uris.jsonl", source: "lead", records, bytes }]);
  const marker = Buffer.byteLength("[base64 data dropped]");
  assert.equal(stats.bytes.binary, 40 * (Buffer.byteLength(uri) - marker));
  assert.equal(stats.bytes.kept, textBytes(events));
  assert.equal(stats.bytes.overcounted, 0);
  assert.ok(stats.bytes.structure > 0);
  assert.equal(sumParts(stats.bytes), bytes);
});

test("an overcount is reported, never hidden in a negative part", () => {
  const bytes = accountBytes({ total: 100, kept: 90, dropped: { metadata: 30 } });
  assert.equal(bytes.structure, 0);
  assert.equal(bytes.overcounted, 20);
  for (const value of Object.values(bytes)) assert.ok(value >= 0);
  const exact = accountBytes({ total: 100, kept: 60, dropped: { metadata: 30 } });
  assert.equal(exact.structure, 10);
  assert.equal(exact.overcounted, 0);
});

test("a window narrowing and a restored reference keep the parts adding up", () => {
  const before = { total: 1000, kept: 400, metadata: 100, reasoning: 50, binary: 0, toolDetails: 0, providerCopy: 0, repeated: 300, narrowed: 0, structure: 150 };
  // The window leaves out 120 bytes of event text; one restored reference
  // brings back 250 bytes in place of a 30-byte marker.
  const after = narrowBytes(before, { keptBytes: 400 - 120 + 220, narrowedBytes: 120 });
  assert.equal(after.kept, 500);
  assert.equal(after.narrowed, 120);
  assert.equal(after.repeated, 80);
  assert.equal(after.structure, 150);
  assert.equal(sumParts(after), 1000);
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
