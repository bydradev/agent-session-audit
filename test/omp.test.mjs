import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as omp from "../src/transcripts/omp.mjs";
import {
  detectFormat,
  discoverSessionFiles,
  formats,
  parseTranscriptFile,
  readJsonl,
} from "../src/transcripts/index.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/omp/", import.meta.url));
const fixture = (name) => join(fixtures, name);
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const droppedByCategory = (record) =>
  Object.fromEntries(omp.droppedForRecord(record).map(({ category, bytes }) => [category, bytes]));

test("registers as the omp format", () => {
  assert.equal(omp.name, "omp");
  assert.ok(formats.includes(omp));
  const path = fixture("normal.jsonl");
  assert.equal(detectFormat(path, readJsonl(path)), omp);
});

test("detect accepts OMP JSONL and rejects foreign JSONL", () => {
  assert.equal(omp.detect("session.jsonl", [{ type: "session", version: 1 }]), true);
  assert.equal(
    omp.detect("session.jsonl", [{ type: "message", message: { role: "user", content: [] } }]),
    true,
  );
  assert.equal(omp.detect("session.txt", [{ type: "session", version: 1 }]), false);
  assert.equal(omp.detect("session.jsonl", []), false);
  assert.equal(omp.detect("session.jsonl", readJsonl(fixture("foreign.jsonl"))), false);
});

test("parseRecord maps a user text message", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const events = omp.parseRecord(records[2], {
    file: "normal.jsonl",
    source: "lead",
    recordIndex: 2,
  });
  assert.deepEqual(events, [
    {
      role: "user",
      kind: "text",
      text: "List the files in the project.",
      timestamp: "2026-12-16T10:00:00.000Z",
      source: "lead",
      file: "normal.jsonl",
      recordIndex: 2,
    },
  ]);
});

test("parseRecord emits assistant text and tool call events", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const events = omp.parseRecord(records[3], { file: "f.jsonl", source: "lead", recordIndex: 3 });
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "text");
  assert.equal(events[0].role, "assistant");
  assert.equal(events[0].text, "I will list them.");
  assert.deepEqual(events[1], {
    role: "assistant",
    kind: "tool_call",
    tool: "bash",
    command: "ls -la",
    text: '{"command":"ls -la"}',
    timestamp: "2026-12-16T10:00:05.000Z",
    source: "lead",
    file: "f.jsonl",
    recordIndex: 3,
    callId: "t1",
  });
});

test("parseRecord maps a toolResult block to one tool event", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const [event] = omp.parseRecord(records[4], { file: "f.jsonl", source: "lead", recordIndex: 4 });
  assert.equal(event.role, "tool");
  assert.equal(event.kind, "tool_result");
  assert.equal(event.tool, "bash");
  assert.equal(event.command, undefined);
  assert.equal(event.text, "README.md\nsrc\n");
  assert.equal(event.callId, "t1");
});

test("parseRecord ignores non-message records", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  assert.deepEqual(omp.parseRecord(records[0], {}), []);
  assert.deepEqual(omp.parseRecord(records[1], {}), []);
});

test("parseRecord drops thinking and image blocks", () => {
  const records = readJsonl(fixture("thinking-image.jsonl"));
  const events = omp.parseRecord(records[1], { file: "f.jsonl", source: "lead", recordIndex: 1 });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "Here is the answer.");

  const [result] = omp.parseRecord(records[3], { file: "f.jsonl", source: "lead", recordIndex: 3 });
  assert.equal(result.kind, "tool_result");
  assert.equal(result.text, "partial output");
});

test("deriveCommand maps known tools and coerces arguments", () => {
  assert.equal(omp.deriveCommand("bash", { command: "npm test" }), "npm test");
  assert.equal(omp.deriveCommand("Bash", '{"command":"echo hi"}'), "echo hi");
  assert.equal(omp.deriveCommand("shell", { command: ["npm", "test"] }), "npm test");
  assert.equal(omp.deriveCommand("read", { file_path: "/a.txt" }), "/a.txt");
  assert.equal(omp.deriveCommand("write", { path: "/b.txt" }), "/b.txt");
  assert.equal(omp.deriveCommand("edit", { file_path: "/c.txt" }), "/c.txt");
  assert.equal(omp.deriveCommand("grep", { query: "TODO" }), "TODO");
  assert.equal(omp.deriveCommand("grep", { pattern: "TODO" }), "TODO");
  assert.equal(omp.deriveCommand("glob", { query: "*.mjs" }), "*.mjs");
  assert.equal(omp.deriveCommand("glob", { pattern: "*.mjs" }), "*.mjs");
  assert.equal(omp.deriveCommand("fetch", { url: "https://example.com" }), "https://example.com");
  assert.equal(omp.deriveCommand("other", { command: "nope" }), undefined);
  assert.equal(omp.deriveCommand("bash", null), undefined);
  assert.equal(omp.deriveCommand("bash", "not json"), undefined);
});

test("droppedForRecord counts metadata, reasoning and binary blocks", () => {
  const records = readJsonl(fixture("thinking-image.jsonl"));
  assert.deepEqual(droppedByCategory(records[0]), { metadata: jsonBytes(records[0]) });
  assert.deepEqual(droppedByCategory(records[1]), {
    reasoning: jsonBytes(records[1].message.content[0]),
    binary: jsonBytes(records[1].message.content[2]),
  });
  assert.deepEqual(droppedByCategory(records[2]), {
    binary: jsonBytes(records[2].message.content[1]),
  });
  assert.deepEqual(droppedByCategory(records[3]), {
    binary: jsonBytes(records[3].message.content[0].content[1]),
  });
  assert.deepEqual(droppedByCategory(records[4]), {});
});

test("metadata comes from the session record and parentSession", () => {
  const meta = omp.metadata(readJsonl(fixture("normal.jsonl")));
  assert.deepEqual(meta, {
    sessionId: "sess_normal",
    parentSession: undefined,
    cwd: "/home/you/project",
    version: 1,
  });

  const child = omp.metadata(
    readJsonl(join(fixtures, "discovery", "sess_parent", "2026-12-16T10-01-00_sess_child.jsonl")),
  );
  assert.equal(child.sessionId, "sess_child");
  assert.equal(child.parentSession, "/home/you/project/sessions/2026-12-16T10-00-00_sess_parent.jsonl");
});

test("readJsonl names the file and line of a malformed line", () => {
  assert.throws(
    () => readJsonl(fixture("malformed.jsonl")),
    (error) =>
      error.message.includes("malformed.jsonl") &&
      error.message.includes("line 2") &&
      error.message.startsWith("Malformed JSONL"),
  );
});

test("parseTranscriptFile returns format, events, records, metadata and bytes", () => {
  const path = fixture("normal.jsonl");
  const parsed = parseTranscriptFile(path, { source: "lead" });
  assert.equal(parsed.format, omp);
  assert.equal(parsed.records.length, 9);
  assert.equal(parsed.events.length, 7);
  assert.equal(parsed.metadata.sessionId, "sess_normal");
  assert.equal(parsed.bytes, statSync(path).size);
  assert.ok(parsed.events.every((event) => event.source === "lead"));
  assert.deepEqual(
    parsed.events.map((event) => event.recordIndex),
    [2, 3, 3, 4, 5, 6, 8],
  );
});

test("parseTranscriptFile rejects an unrecognized format", () => {
  assert.throws(
    () => parseTranscriptFile(fixture("foreign.jsonl")),
    /Unrecognized transcript format: .*foreign\.jsonl/,
  );
});

test("discoverSessionFiles returns a file input as the lead", () => {
  const path = fixture("normal.jsonl");
  assert.deepEqual(discoverSessionFiles(path), { lead: path, children: [] });
});

test("discoverSessionFiles finds the lead and its children", () => {
  const root = join(fixtures, "discovery");
  const { lead, children } = discoverSessionFiles(root);
  assert.equal(lead, join(root, "2026-12-16T10-00-00_sess_parent.jsonl"));
  assert.deepEqual(
    children.map((child) => child.name),
    ["2026-12-16T10-01-00_sess_child", "2026-12-16T10-02-00_sess_grandchild"],
  );
  assert.deepEqual(
    children.map((child) => child.path),
    [
      join(root, "sess_parent", "2026-12-16T10-01-00_sess_child.jsonl"),
      join(root, "sess_parent", "sub", "2026-12-16T10-02-00_sess_grandchild.jsonl"),
    ],
  );
});

test("discoverSessionFiles throws when no session file is found", () => {
  assert.throws(
    () => discoverSessionFiles(join(fixtures, "does-not-exist")),
    /No session file found/,
  );
});

test("a session id that escapes the project directory is rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-escape-"));
  const outside = mkdtempSync(join(tmpdir(), "omp-outside-"));
  try {
    const session = {
      type: "session",
      version: 3,
      id: "../" + outside.split("/").pop(),
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/home/you/project",
    };
    writeFileSync(
      join(dir, "lead.jsonl"),
      `${JSON.stringify(session)}\n${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } })}\n`,
    );
    writeFileSync(join(outside, "secret.jsonl"), '{"type":"session","version":3,"id":"x"}\n');
    const outsideId = outside.split("/").pop();
    assert.throws(
      () => discoverSessionFiles(dir),
      (error) => /Unsafe session id/.test(error.message) && !error.message.includes(outsideId),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a text block in a toolResult message is tool output", () => {
  const records = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "command output" }],
      },
    },
  ];
  const events = omp.parseRecord(records[0], { file: "inline.jsonl", source: "lead", recordIndex: 0 });
  assert.equal(events[0].kind, "tool_result");
  assert.equal(events[0].tool, "bash");
  assert.equal(events[0].text, "command output");
});

test("a malformed line's content never reaches the error message", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bad-"));
  try {
    const path = join(dir, "bad.jsonl");
    writeFileSync(path, '{"type":"session","version":3}\n{"secret":"sk-abcdefghijklmnopqrstuvwxyz012345"\n');
    assert.throws(
      () => readJsonl(path),
      (error) =>
        error.message.includes("bad.jsonl") &&
        error.message.includes("line 2") &&
        !error.message.includes("sk-abcdefghijklmnopqrstuvwxyz012345") &&
        !error.message.includes("secret"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
