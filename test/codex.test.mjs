import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";
import * as codex from "../src/transcripts/codex.mjs";
import {
  detectFormat,
  discoverSessionFiles,
  formats,
  parseTranscriptFile,
  readJsonl,
  sessionChildren,
} from "../src/transcripts/index.mjs";
import { buildNarrowingError, packRequest } from "../src/pack.mjs";
import { commitTimes, filterEventsByWindow } from "../src/repo.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/codex/", import.meta.url));
const fixture = (name) => join(fixtures, name);
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const droppedByCategory = (record) =>
  Object.fromEntries(codex.droppedForRecord(record).map(({ category, bytes }) => [category, bytes]));

function git(cwd, args, env) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

function commit(repo, message, date) {
  git(repo, ["add", "-A"]);
  const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : undefined;
  git(repo, ["commit", "-q", "-m", message], env);
  return git(repo, ["rev-parse", "--short", "HEAD"]);
}

test("registers as the codex format", () => {
  assert.equal(codex.name, "codex");
  assert.ok(formats.includes(codex));
  const path = fixture("normal.jsonl");
  assert.equal(detectFormat(path, readJsonl(path)), codex);
});

test("detect accepts Codex rollouts and rejects foreign JSONL", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  assert.equal(codex.detect("rollout-2026-12-16.jsonl", records), true);
  assert.equal(codex.detect("rollout-2026-12-16.jsonl.zst", records), true);
  assert.equal(codex.detect("rollout.txt", records), false);
  assert.equal(codex.detect("rollout.jsonl", []), false);
  assert.equal(codex.detect("rollout.jsonl", readJsonl(fixture("foreign.jsonl"))), false);
});

test("parseRecord maps a user text message with its timestamp", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const events = codex.parseRecord(records[1], {
    file: "normal.jsonl",
    source: "lead",
    recordIndex: 1,
  });
  assert.deepEqual(events, [
    {
      role: "user",
      kind: "text",
      text: "List the files in the project.",
      timestamp: "2026-12-16T10:00:01.000Z",
      source: "lead",
      file: "normal.jsonl",
      recordIndex: 1,
    },
  ]);
});

test("parseRecord maps function_call to a tool call with its command", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const [event] = codex.parseRecord(records[4], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 4,
  });
  assert.deepEqual(event, {
    role: "assistant",
    kind: "tool_call",
    tool: "exec_command",
    command: "ls -la",
    text: '{"cmd":"ls -la","workdir":"/home/you/project"}',
    timestamp: "2026-12-16T10:00:04.000Z",
    source: "lead",
    file: "f.jsonl",
    recordIndex: 4,
    callId: "call_1",
  });
});

test("parseRecord maps function_call_output to a tool result", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  const [event] = codex.parseRecord(records[5], {
    file: "f.jsonl",
    source: "lead",
    recordIndex: 5,
  });
  assert.equal(event.role, "tool");
  assert.equal(event.kind, "tool_result");
  assert.equal(event.text, "README.md\nsrc\n");
  assert.equal(event.timestamp, "2026-12-16T10:00:05.000Z");
  assert.equal("tool" in event, false);
  assert.equal(event.callId, "call_1");
});

test("parseRecord maps the newer custom tool call and output", () => {
  const records = readJsonl(fixture("custom-tools.jsonl"));
  const [call] = codex.parseRecord(records[1], { file: "c.jsonl", source: "lead", recordIndex: 1 });
  assert.equal(call.kind, "tool_call");
  assert.equal(call.tool, "exec");
  assert.equal(call.command, "npm test");

  const [result] = codex.parseRecord(records[2], { file: "c.jsonl", source: "lead", recordIndex: 2 });
  assert.equal(result.kind, "tool_result");
  assert.equal(result.text, "ok 1 - passes\n");
});

test("parseRecord drops reasoning without emitting an event", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  assert.deepEqual(codex.parseRecord(records[3], { recordIndex: 3 }), []);
  assert.deepEqual(droppedByCategory(records[3]), {
    reasoning: jsonBytes(records[3].payload),
  });
});

test("parseRecord ignores metadata records", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  for (const index of [0, 2, 6, 8]) {
    assert.deepEqual(codex.parseRecord(records[index], { recordIndex: index }), []);
  }
});

test("droppedForRecord counts metadata, reasoning and binary bytes", () => {
  const records = readJsonl(fixture("normal.jsonl"));
  assert.deepEqual(droppedByCategory(records[0]), { metadata: jsonBytes(records[0]) });
  assert.deepEqual(droppedByCategory(records[2]), { metadata: jsonBytes(records[2]) });
  assert.deepEqual(droppedByCategory(records[6]), { metadata: jsonBytes(records[6]) });
  assert.deepEqual(droppedByCategory(records[1]), {});
  assert.deepEqual(droppedByCategory(records[4]), {});
  assert.deepEqual(droppedByCategory(records[5]), {});

  const mixed = {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "hi" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        { type: "encrypted_content", encrypted_content: "secret" },
      ],
    },
  };
  assert.deepEqual(droppedByCategory(mixed), {
    binary: jsonBytes(mixed.payload.content[1]),
    reasoning: jsonBytes(mixed.payload.content[2]),
  });
});

test("droppedForRecord counts images in tool output as binary and display copies by what they repeat", () => {
  const output = {
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id: "call_1",
      output: [
        { type: "input_text", text: "screenshot taken" },
        { type: "input_image", image_url: "data:image/png;base64,QUJDREVGR0g=" },
      ],
    },
  };
  assert.deepEqual(droppedByCategory(output), { binary: jsonBytes(output.payload.output[1]) });
  assert.deepEqual(droppedByCategory({ ...output, payload: { ...output.payload, type: "custom_tool_call_output" } }), {
    binary: jsonBytes(output.payload.output[1]),
  });

  const command = {
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "CommandExecution", id: "item_1", command: "npm test", aggregated_output: "ok 1 - adds\n# pass 1", exit_code: 0 },
    },
  };
  assert.deepEqual(droppedByCategory(command), { toolDetails: jsonBytes(command) });
  const execEnd = { type: "event_msg", payload: { type: "exec_command_end", call_id: "call_1", aggregated_output: "done" } };
  assert.deepEqual(droppedByCategory(execEnd), { toolDetails: jsonBytes(execEnd) });
  const reasoning = { type: "event_msg", payload: { type: "item_completed", item: { type: "Reasoning", summary_text: ["thinking"] } } };
  assert.deepEqual(droppedByCategory(reasoning), { reasoning: jsonBytes(reasoning) });
  const agentReasoning = { type: "event_msg", payload: { type: "agent_reasoning", text: "thinking" } };
  assert.deepEqual(droppedByCategory(agentReasoning), { reasoning: jsonBytes(agentReasoning) });
  // A display copy of a message and a token count stay storage metadata.
  const message = { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", content: "done" } } };
  assert.deepEqual(droppedByCategory(message), { metadata: jsonBytes(message) });
  const tokens = { type: "event_msg", payload: { type: "token_count", info: null } };
  assert.deepEqual(droppedByCategory(tokens), { metadata: jsonBytes(tokens) });
});

test("metadata reads session_meta and links a child through parent_thread_id", () => {
  const parent = codex.metadata(readJsonl(fixture("normal.jsonl")));
  assert.equal(parent.sessionId, "thread_codex_parent");
  assert.equal(parent.cwd, "/home/you/project");
  assert.equal(parent.version, "0.178.0");
  assert.equal(parent.parentThreadId, undefined);
  assert.equal(parent.model, "gpt-5-codex");
  assert.deepEqual(parent.tokenUsage, {
    input_tokens: 120,
    cached_input_tokens: 0,
    output_tokens: 30,
    reasoning_output_tokens: 10,
    total_tokens: 150,
  });

  const child = codex.metadata(readJsonl(fixture("child.jsonl")));
  assert.equal(child.sessionId, "thread_codex_child");
  assert.equal(child.parentThreadId, parent.sessionId);
});

test("parseTranscriptFile returns format, events, records, metadata and bytes", () => {
  const path = fixture("normal.jsonl");
  const parsed = parseTranscriptFile(path, { source: "lead" });
  assert.equal(parsed.format, codex);
  assert.equal(parsed.records.length, 9);
  assert.equal(parsed.events.length, 4);
  assert.deepEqual(
    parsed.events.map((event) => event.kind),
    ["text", "tool_call", "tool_result", "text"],
  );
  assert.deepEqual(
    parsed.events.map((event) => event.recordIndex),
    [1, 4, 5, 7],
  );
  assert.ok(parsed.events.every((event) => event.timestamp));
  assert.equal(parsed.metadata.sessionId, "thread_codex_parent");
  assert.equal(parsed.bytes, Buffer.byteLength(readFileSync(path, "utf8"), "utf8"));
});

test("a Codex run can be filtered by a commit window", async () => {
  const repo = mkdtempSync(join(tmpdir(), "asa-codex-window-"));
  try {
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Test User"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(repo, "base.txt"), "base\n");
    commit(repo, "base", "2026-12-16T10:00:03+00:00");
    writeFileSync(join(repo, "head.txt"), "head\n");
    commit(repo, "head", "2026-12-16T10:00:05+00:00");

    const { baseTime, headTime } = await commitTimes({ repoPath: repo, base: "HEAD~1", head: "HEAD" });
    const { events } = parseTranscriptFile(fixture("normal.jsonl"));
    const result = filterEventsByWindow(events, { baseTime, headTime });

    assert.deepEqual(
      result.events.map((event) => event.kind),
      ["tool_call", "tool_result"],
    );
    assert.equal(result.dropped, 2);
    assert.equal(result.droppedBytes, Buffer.byteLength("List the files in the project.", "utf8") + Buffer.byteLength("I will list them.", "utf8"));
    assert.equal(result.undated, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an over-limit Codex pack returns the narrowing error with both options", () => {
  const { events } = parseTranscriptFile(fixture("normal.jsonl"));
  const packed = packRequest({ rules: [], events, maxContext: 1000 });
  assert.equal(packed.overLimit, true);

  const error = buildNarrowingError({
    estimate: packed.estimate,
    maxContext: 1000,
    outputReserve: 65536,
    events,
  });
  assert.equal(error.exitCode, 2);
  assert.match(error.message, /--window <base>\.\.<head>/);
  assert.match(error.message, /--lead-only/);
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

test("readJsonl decompresses a .jsonl.zst rollout when node:zlib supports zstd", (t) => {
  if (typeof zlib.zstdCompressSync !== "function" || typeof zlib.zstdDecompressSync !== "function") {
    t.skip("node:zlib has no zstd support in this Node version");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "asa-codex-zst-"));
  try {
    const path = join(dir, "rollout-2026-12-16T10-00-00-thread_codex_parent.jsonl.zst");
    writeFileSync(path, zlib.zstdCompressSync(readFileSync(fixture("normal.jsonl"))));
    assert.deepEqual(readJsonl(path), readJsonl(fixture("normal.jsonl")));

    const parsed = parseTranscriptFile(path);
    assert.equal(parsed.format, codex);
    assert.equal(parsed.events.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverSessionFiles links a Codex subagent rollout through parent_thread_id", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-discover-"));
  try {
    copyFileSync(fixture("normal.jsonl"), join(dir, "rollout-a.jsonl"));
    copyFileSync(fixture("child.jsonl"), join(dir, "rollout-b.jsonl"));
    const { lead, children } = discoverSessionFiles(dir);
    assert.equal(basename(lead), "rollout-a.jsonl");
    assert.deepEqual(children.map((child) => basename(child.path)), ["rollout-b.jsonl"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory of compressed rollouts is discovered, and bytes is the input size", (t) => {
  if (typeof zlib.zstdCompressSync !== "function") {
    t.skip("node:zlib has no zstd support in this Node version");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "codex-zst-dir-"));
  try {
    const compressed = join(dir, "rollout-z.jsonl.zst");
    writeFileSync(compressed, zlib.zstdCompressSync(readFileSync(fixture("normal.jsonl"))));
    const { lead } = discoverSessionFiles(dir);
    assert.equal(lead, compressed);
    const parsed = parseTranscriptFile(compressed);
    assert.equal(parsed.bytes, statSync(compressed).size);
    assert.equal(parsed.records[0].type, "session_meta");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local_shell_call and web_search_call are tool calls, not metadata", () => {
  const shell = {
    type: "response_item",
    timestamp: "2026-12-16T00:00:00.000Z",
    payload: { type: "local_shell_call", call_id: "c1", action: { type: "exec", command: ["npm", "test"] } },
  };
  const shellEvents = codex.parseRecord(shell, { file: "f.jsonl", source: "lead", recordIndex: 0 });
  assert.equal(shellEvents[0].kind, "tool_call");
  assert.equal(shellEvents[0].tool, "local_shell");
  assert.equal(shellEvents[0].command, "npm test");
  assert.equal(droppedByCategory(shell).metadata, undefined);

  const search = {
    type: "response_item",
    payload: { type: "web_search_call", action: { type: "search", query: "subq savant context" } },
  };
  const searchEvents = codex.parseRecord(search, { file: "f.jsonl", source: "lead", recordIndex: 1 });
  assert.equal(searchEvents[0].kind, "tool_call");
  assert.equal(searchEvents[0].tool, "web_search");
  assert.equal(searchEvents[0].command, undefined);
  assert.match(searchEvents[0].text, /subq savant context/);
  const oldSearch = { type: "response_item", payload: { type: "web_search_call", query: "old shape" } };
  assert.match(codex.parseRecord(oldSearch, { recordIndex: 2 })[0].text, /old shape/);
  assert.equal(droppedByCategory(search).metadata, undefined);
});

test("a directory holding only an orphan child rollout uses it as the lead", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-orphan-"));
  try {
    copyFileSync(fixture("child.jsonl"), join(dir, "rollout-child.jsonl"));
    const { lead, children } = discoverSessionFiles(dir);
    assert.equal(basename(lead), "rollout-child.jsonl");
    assert.deepEqual(children, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a compressed rollout inside a child directory is listed", (t) => {
  if (typeof zlib.zstdCompressSync !== "function") {
    t.skip("node:zlib has no zstd support in this Node version");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "codex-zst-child-"));
  try {
    copyFileSync(fixture("normal.jsonl"), join(dir, "rollout-parent.jsonl"));
    const childDir = join(dir, "thread_codex_parent");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(join(childDir, "rollout-z.jsonl.zst"), zlib.zstdCompressSync(readFileSync(fixture("normal.jsonl"))));
    const { children } = discoverSessionFiles(dir);
    assert.deepEqual(children.map((child) => basename(child.path)), ["rollout-z.jsonl.zst"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shell_command and every web-search action keep their command", () => {
  const shell = {
    type: "response_item",
    payload: { type: "function_call", name: "shell_command", arguments: '{"command":"npm test"}', call_id: "c" },
  };
  assert.equal(codex.parseRecord(shell, { recordIndex: 0 })[0].command, "npm test");
  const page = {
    type: "response_item",
    payload: { type: "web_search_call", action: { type: "open_page", url: "https://example.com/x" } },
  };
  assert.equal(codex.parseRecord(page, { recordIndex: 1 })[0].command, undefined);
  assert.match(codex.parseRecord(page, { recordIndex: 1 })[0].text, /https:\/\/example\.com\/x/);
  const multi = {
    type: "response_item",
    payload: { type: "web_search_call", action: { type: "search", queries: ["a", "b"] } },
  };
  assert.match(codex.parseRecord(multi, { recordIndex: 2 })[0].text, /"queries":\["a","b"\]/);
});

test("a session header larger than one read chunk still links its child", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-big-header-"));
  try {
    const parent = join(dir, "rollout-parent.jsonl");
    writeFileSync(
      parent,
      `${JSON.stringify({ type: "session_meta", payload: { id: "thread_big", cwd: "/work/x", padding: "x".repeat(70_000) } })}\n`,
    );
    writeFileSync(
      join(dir, "rollout-child.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "thread_kid", parent_thread_id: "thread_big", cwd: "/work/x" } })}\n`,
    );
    assert.deepEqual(
      sessionChildren(parent).map((child) => basename(child.path)),
      ["rollout-child.jsonl"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
