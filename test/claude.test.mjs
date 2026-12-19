import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as claude from "../src/transcripts/claude.mjs";
import {
  detectFormat,
  discoverSessionFiles,
  formats,
  parseTranscriptFile,
  readJsonl,
} from "../src/transcripts/index.mjs";
import { buildEvents } from "../src/events.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/claude/", import.meta.url));
const fixture = (name) => join(fixtures, name);
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const droppedByCategory = (record) =>
  Object.fromEntries(claude.droppedForRecord(record).map(({ category, bytes }) => [category, bytes]));

test("registers as the claude format", () => {
  assert.equal(claude.name, "claude");
  assert.ok(formats.includes(claude));
  const path = fixture("normal.jsonl");
  assert.equal(detectFormat(path, readJsonl(path)), claude);
});

test("detect accepts Claude JSONL and rejects foreign JSONL", () => {
  assert.equal(
    claude.detect("session.jsonl", [
      {
        type: "user",
        uuid: "u1",
        sessionId: "s1",
        message: { role: "user", content: "hi" },
      },
    ]),
    true,
  );
  assert.equal(
    claude.detect("session.jsonl", [
      { type: "system", subtype: "turn_duration", sessionId: "s1" },
    ]),
    true,
  );
  assert.equal(claude.detect("session.txt", readJsonl(fixture("normal.jsonl"))), false);
  assert.equal(claude.detect("session.jsonl", []), false);
  assert.equal(claude.detect("session.jsonl", readJsonl(fixture("foreign.jsonl"))), false);
});

test("parseRecord maps a user text message", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const events = claude.parseRecord(records[0], {
    file: "normal.jsonl",
    source: "lead",
    recordIndex: 0,
  });
  assert.deepEqual(events, [
    {
      role: "user",
      kind: "text",
      text: "List the files in the project.",
      timestamp: "2026-12-16T10:00:00.000Z",
      source: "lead",
      file: "normal.jsonl",
      recordIndex: 0,
    },
  ]);
});

test("parseRecord emits assistant text and tool call events", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const events = claude.parseRecord(records[2], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 2,
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "text");
  assert.equal(events[0].role, "assistant");
  assert.equal(events[0].text, "I will list them.");
  assert.deepEqual(events[1], {
    role: "assistant",
    kind: "tool_call",
    tool: "Bash",
    command: "ls -la",
    text: '{"command":"ls -la"}',
    timestamp: "2026-12-16T10:00:05.000Z",
    source: "lead",
    file: "f.jsonl",
    recordIndex: 2,
    callId: "toolu_01",
  });
});

test("parseRecord maps a tool_result to one tool event", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const [event] = claude.parseRecord(records[3], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 3,
  });
  assert.equal(event.role, "tool");
  assert.equal(event.kind, "tool_result");
  assert.equal(event.tool, undefined);
  assert.equal(event.text, "README.md\nsrc\n");
  assert.equal(event.callId, "toolu_01");
});

test("parseRecord ignores metadata records and meta user records", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  assert.deepEqual(claude.parseRecord(records[1], {}), []);
  assert.deepEqual(claude.parseRecord(records[4], {}), []);
  assert.deepEqual(claude.parseRecord(records[6], {}), []);

  // isMeta user records are conversation: Claude Code stores expanded skill
  // instructions and reminders there.
  const thinking = readJsonl(fixture("thinking.jsonl"));
  const meta = claude.parseRecord(thinking[2], { recordIndex: 2 });
  assert.equal(meta.length, 1);
  assert.equal(meta[0].text, "Meta reminder");
});

test("parseRecord drops thinking and image blocks", () => {
  const records = readJsonl(fixture("thinking.jsonl"));
  const events = claude.parseRecord(records[0], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 0,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "Here is the answer.");

  const [result] = claude.parseRecord(records[1], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 1,
  });
  assert.equal(result.kind, "tool_result");
  assert.equal(result.text, "partial output");
});

test("deriveCommand maps Claude tool names and coerces arguments", () => {
  assert.equal(claude.deriveCommand("Bash", { command: "npm test" }), "npm test");
  assert.equal(claude.deriveCommand("Bash", '{"command":"echo hi"}'), "echo hi");
  assert.equal(claude.deriveCommand("Read", { file_path: "/a.txt" }), "/a.txt");
  assert.equal(claude.deriveCommand("Write", { path: "/b.txt" }), "/b.txt");
  assert.equal(claude.deriveCommand("Edit", { file_path: "/c.txt" }), "/c.txt");
  assert.equal(claude.deriveCommand("Grep", { query: "TODO" }), "TODO");
  assert.equal(claude.deriveCommand("Grep", { pattern: "TODO" }), "TODO");
  assert.equal(claude.deriveCommand("Glob", { query: "*.mjs" }), "*.mjs");
  assert.equal(claude.deriveCommand("Task", { description: "find it" }), undefined);
  assert.equal(claude.deriveCommand("Bash", null), undefined);
  assert.equal(claude.deriveCommand("Bash", "not json"), undefined);
});

test("droppedForRecord counts metadata, reasoning and binary blocks", () => {
  const records = readJsonl(fixture("thinking.jsonl"));
  assert.deepEqual(droppedByCategory(records[0]), {
    reasoning: jsonBytes(records[0].message.content[0]),
    binary: jsonBytes(records[0].message.content[2]),
  });
  assert.deepEqual(droppedByCategory(records[1]), {
    binary: jsonBytes(records[1].message.content[0].content[1]),
  });
  assert.equal(droppedByCategory(records[2]).metadata, undefined);
  assert.deepEqual(droppedByCategory(records[3]), {});

  const normal = readJsonl(fixture("normal.jsonl"));
  assert.deepEqual(droppedByCategory(normal[1]), { metadata: jsonBytes(normal[1]) });
  assert.deepEqual(droppedByCategory(normal[4]), { metadata: jsonBytes(normal[4]) });
  assert.deepEqual(droppedByCategory(normal[6]), { metadata: jsonBytes(normal[6]) });
});

test("metadata comes from sessionId or session_id, cwd and version", () => {
  assert.deepEqual(claude.metadata(readJsonl(fixture("normal.jsonl"))), {
    sessionId: "22222222-2222-4222-8222-222222222222",
    parentSession: undefined,
    cwd: "/home/you/project",
    version: "2.1.0",
  });
  assert.equal(claude.metadata([{ type: "attachment", session_id: "sess_x" }]).sessionId, "sess_x");
  assert.deepEqual(claude.metadata([]), {
    sessionId: undefined,
    parentSession: undefined,
    cwd: undefined,
    version: undefined,
  });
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
  assert.equal(parsed.format, claude);
  assert.equal(parsed.records.length, 7);
  assert.equal(parsed.events.length, 5);
  assert.equal(parsed.metadata.sessionId, "22222222-2222-4222-8222-222222222222");
  assert.equal(parsed.bytes, statSync(path).size);
  assert.ok(parsed.events.every((event) => event.source === "lead"));
  assert.deepEqual(
    parsed.events.map((event) => event.recordIndex),
    [0, 2, 2, 3, 5],
  );
});

test("parseTranscriptFile rejects an unrecognized format", () => {
  assert.throws(
    () => parseTranscriptFile(fixture("foreign.jsonl")),
    /Unrecognized transcript format: .*foreign\.jsonl/,
  );
});

test("buildEvents numbers Claude events and counts metadata drops", () => {
  const path = fixture("normal.jsonl");
  const records = readJsonl(path);
  const { events, stats } = buildEvents([{ path, source: "lead", records }]);

  assert.deepEqual(
    events.map((event) => event.id),
    ["E000001", "E000002", "E000003", "E000004", "E000005"],
  );
  assert.deepEqual(
    events.map((event) => event.role),
    ["user", "assistant", "assistant", "tool", "assistant"],
  );
  assert.deepEqual(
    events.map((event) => event.kind),
    ["text", "text", "tool_call", "tool_result", "text"],
  );
  assert.equal(events[2].tool, "Bash");
  assert.equal(events[2].command, "ls -la");
  assert.equal(stats.dropped.metadata, jsonBytes(records[1]) + jsonBytes(records[4]) + jsonBytes(records[6]));
  assert.equal(stats.dropped.reasoning, 0);
  assert.equal(stats.dropped.binary, 0);
});

test("discoverSessionFiles returns a Claude file input as the lead", () => {
  const path = fixture("normal.jsonl");
  assert.deepEqual(discoverSessionFiles(path), { lead: path, children: [] });
});

test("discoverSessionFiles links the lead to subagent and sidechain files", () => {
  const root = join(fixtures, "discovery");
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const { lead, children } = discoverSessionFiles(root);

  assert.equal(lead, join(root, `${sessionId}.jsonl`));
  assert.deepEqual(
    children.map((child) => child.name),
    ["agent-abcdef0123456789a", "sidechain-bbbbbbbb"],
  );
  assert.deepEqual(
    children.map((child) => child.path),
    [
      join(root, sessionId, "subagents", "agent-abcdef0123456789a.jsonl"),
      join(root, "sidechain-bbbbbbbb.jsonl"),
    ],
  );

  const subagent = parseTranscriptFile(children[0].path, { source: "subagent:agent-abcdef0123456789a" });
  assert.equal(subagent.format, claude);
  assert.equal(subagent.metadata.sessionId, sessionId);
  assert.ok(subagent.events.every((event) => event.source === "subagent:agent-abcdef0123456789a"));
});

test("discoverSessionFiles throws when no session file is found", () => {
  assert.throws(
    () => discoverSessionFiles(join(fixtures, "does-not-exist")),
    /No session file found/,
  );
});

test("a session id that escapes the project directory is not followed", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-root-"));
  const outside = mkdtempSync(join(tmpdir(), "claude-outside-"));
  try {
    const outsideId = outside.split("/").pop();
    writeFileSync(
      join(root, "lead.jsonl"),
      `${JSON.stringify({ type: "user", uuid: "u1", sessionId: `../${outsideId}`, message: { role: "user", content: "hi" }, timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
    );
    writeFileSync(join(outside, "secret.jsonl"), '{"type":"user","message":{"role":"user","content":"x"}}\n');
    const { children } = discoverSessionFiles(root);
    assert.deepEqual(children, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

const record = (id, extra = {}) =>
  JSON.stringify({
    type: "user",
    uuid: id,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "hi" },
    ...extra,
  }) + "\n";

test("a file with both sidechain and normal records is still a lead", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-mixed-"));
  try {
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const lead = join(root, `${sessionId}.jsonl`);
    writeFileSync(lead, record("u1", { isSidechain: true }) + record("u2"));
    writeFileSync(join(root, "newer-sidechain.jsonl"), record("u3", { isSidechain: true }));
    assert.equal(discoverSessionFiles(root).lead, lead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked session directory that escapes the root is rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-link-root-"));
  const outside = mkdtempSync(join(tmpdir(), "claude-link-out-"));
  try {
    const sessionId = "33333333-3333-4333-8333-333333333333";
    writeFileSync(join(root, `${sessionId}.jsonl`), record("u1"));
    writeFileSync(join(outside, "x.jsonl"), record("u2"));
    symlinkSync(outside, join(root, sessionId), "dir");
    assert.throws(() => discoverSessionFiles(root), /escapes/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("an isMeta user record is conversation, not metadata", () => {
  const record = {
    type: "user",
    isMeta: true,
    uuid: "u-meta",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "Skill instructions the agent received" }] },
  };
  const events = claude.parseRecord(record, { file: "f.jsonl", source: "lead", recordIndex: 0 });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "Skill instructions the agent received");
  assert.equal(droppedByCategory(record).metadata, undefined);
});

test("redacted thinking counts as reasoning, not binary", () => {
  const record = {
    type: "assistant",
    uuid: "u1",
    sessionId: "s1",
    message: {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque-redacted-reasoning" },
        { type: "text", text: "Done." },
      ],
    },
  };
  const dropped = Object.fromEntries(claude.droppedForRecord(record).map(({ category, bytes }) => [category, bytes]));
  assert.deepEqual(dropped, { reasoning: Buffer.byteLength(JSON.stringify(record.message.content[0]), "utf8") });
  assert.deepEqual(claude.parseRecord(record).map((event) => event.text), ["Done."]);
});
