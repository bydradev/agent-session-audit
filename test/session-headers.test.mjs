// Session files shaped like current Claude Code and OMP versions: the first
// records are not the ones that identify the format or carry the cwd, and OMP
// keeps a lead's children in a directory named like the lead file. All values
// are invented.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectInputFiles, loadEvents } from "../src/audit.mjs";
import { packRequest } from "../src/pack.mjs";
import { runInput, searchSessions } from "../src/search.mjs";
import {
  detectFormat,
  discoverSessionFiles,
  headerEntries,
  readHeaderRecords,
  sessionChildren,
} from "../src/transcripts/index.mjs";

const SESSION = "5f0c2a9e-1b7d-4e3a-9c41-0a6d2e8b7f13";
const ACCOUNT = "a1c0ffee-0000-4000-8000-00000000acc7";
const ORGANIZATION = "0f9a0e9a-0000-4000-8000-0000000000f9";
const CWD = "/Users/you/GitHub/example-repo";

const jsonl = (records) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

function claudeLeadRecords() {
  return [
    { type: "mode", mode: "normal", sessionId: SESSION },
    { type: "permission-mode", permissionMode: "default", sessionId: SESSION },
    { type: "session-owner", accountUuid: ACCOUNT, organizationUuid: ORGANIZATION, sessionId: SESSION },
    { type: "atis-latch", atis: "", sessionId: SESSION },
    {
      type: "user",
      uuid: "u-1",
      parentUuid: null,
      isSidechain: false,
      cwd: CWD,
      sessionId: SESSION,
      timestamp: "2026-12-19T10:00:00.000Z",
      message: { role: "user", content: "Run the tests and report." },
    },
    {
      type: "assistant",
      uuid: "u-2",
      parentUuid: "u-1",
      isSidechain: false,
      cwd: CWD,
      sessionId: SESSION,
      timestamp: "2026-12-19T10:00:05.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "I will delegate the review." }] },
    },
  ];
}

function claudeSubagentRecords() {
  return [
    {
      type: "user",
      uuid: "s-1",
      parentUuid: null,
      isSidechain: true,
      agentId: "a7e1",
      cwd: CWD,
      sessionId: SESSION,
      timestamp: "2026-12-19T10:00:06.000Z",
      message: { role: "user", content: "Review the diff." },
    },
    {
      type: "assistant",
      uuid: "s-2",
      parentUuid: "s-1",
      isSidechain: true,
      agentId: "a7e1",
      cwd: CWD,
      sessionId: SESSION,
      timestamp: "2026-12-19T10:00:09.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "The diff looks fine." }] },
    },
  ];
}

/** <home>/.claude/projects/<escaped-cwd>/<session>.jsonl plus <session>/subagents/. */
function claudeHome() {
  const home = mkdtempSync(join(tmpdir(), "asa-headers-"));
  const project = join(home, ".claude", "projects", "-Users-you-GitHub-example-repo");
  const subagents = join(project, SESSION, "subagents");
  mkdirSync(subagents, { recursive: true });
  const lead = join(project, `${SESSION}.jsonl`);
  writeFileSync(lead, jsonl(claudeLeadRecords()));
  writeFileSync(join(subagents, "agent-a7e1.jsonl"), jsonl(claudeSubagentRecords()));
  writeFileSync(join(subagents, "agent-a7e1.meta.json"), JSON.stringify({ agentType: "reviewer" }));
  return { home, project, lead, child: join(subagents, "agent-a7e1.jsonl") };
}

const OMP_STEM = "2026-12-19T10-00-00-000Z_7c3e9b10-2f4d-4a6b-8e1c-5d9f0a2b3c4d";

function ompRecords({ id, parentSession, title, text }) {
  return [
    { type: "title", v: 1, title, source: "auto", updatedAt: "2026-12-19T10:00:00.000Z", pad: " ".repeat(119) },
    { type: "session", version: 3, id, timestamp: "2026-12-19T10:00:00.000Z", cwd: CWD, title, titleSource: "auto", ...(parentSession ? { parentSession } : {}) },
    { type: "custom", customType: "example", data: {}, id: `${id}-c`, parentId: null, timestamp: "2026-12-19T10:00:00.500Z" },
    {
      type: "message",
      id: `${id}-m1`,
      parentId: `${id}-c`,
      timestamp: "2026-12-19T10:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    },
    {
      type: "message",
      id: `${id}-m2`,
      parentId: `${id}-m1`,
      timestamp: "2026-12-19T10:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: `${text} done` }] },
    },
  ];
}

/** <home>/.omp/agent/sessions/<escaped-cwd>/<stem>.jsonl plus the <stem>/ directory of its children. */
function ompHome() {
  const home = mkdtempSync(join(tmpdir(), "asa-headers-"));
  const project = join(home, ".omp", "agent", "sessions", "-Users-you-GitHub-example-repo");
  const childDir = join(project, OMP_STEM);
  mkdirSync(childDir, { recursive: true });
  const lead = join(project, `${OMP_STEM}.jsonl`);
  writeFileSync(lead, jsonl(ompRecords({ id: "7c3e9b10-2f4d-4a6b-8e1c-5d9f0a2b3c4d", title: "Example", text: "lead prompt" })));
  writeFileSync(
    join(childDir, "Reviewer.jsonl"),
    jsonl(ompRecords({ id: "r-1", parentSession: lead, title: "Reviewer", text: "reviewer prompt" })),
  );
  writeFileSync(join(childDir, "__advisor.jsonl"), jsonl(ompRecords({ id: "adv-1", title: "Advisor", text: "advisor prompt" })));
  writeFileSync(
    join(childDir, "changes.jsonl"),
    jsonl([{ type: "change", at: "2026-12-19T10:00:03.000Z", agent: "Reviewer", tool: "edit", path: "a.txt", base: "x", edit: "y", sum: "z" }]),
  );
  writeFileSync(join(childDir, "Reviewer.md"), "# notes\n");
  return { home, project, lead, childDir };
}

test("readHeaderRecords reads past leading records until the format is known, and stops there", () => {
  const { home, lead } = claudeHome();
  try {
    const records = readHeaderRecords(lead, { until: (read) => detectFormat(lead, read) !== null });
    assert.deepEqual(records.map((record) => record.type), ["mode", "permission-mode", "session-owner", "atis-latch", "user"]);
    assert.equal(readHeaderRecords(lead, { maxRecords: 2 }).length, 2);
    // A byte limit inside a line leaves that line out instead of failing.
    const firstLine = Buffer.byteLength(JSON.stringify(claudeLeadRecords()[0])) + 1;
    assert.equal(readHeaderRecords(lead, { maxBytes: firstLine + 10 }).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a Claude Code lead that opens with mode and session-owner records finds its subagents", async () => {
  const { home, project, lead, child } = claudeHome();
  try {
    const entry = headerEntries(project).find((item) => item.path === lead);
    assert.equal(entry.format?.name, "claude");
    assert.equal(entry.meta.sessionId, SESSION);
    assert.deepEqual(sessionChildren(lead, new Map()).map((item) => item.path), [child]);
    assert.deepEqual(discoverSessionFiles(project), { lead, children: [{ path: child, name: "agent-a7e1" }] });

    const found = await searchSessions({ search: "claude", homeDir: home, stdout: sink() });
    const runs = found.entries.find((item) => item.source.id === "claude").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].repository, "example-repo");
    assert.equal(runs[0].cwd, CWD);
    assert.equal(runs[0].children.length, 1);
    const files = collectInputFiles([runInput(runs[0])]);
    assert.equal(files.length, 2);
    const loaded = await loadEvents([runInput(runs[0])], {});
    assert.equal(loaded.stats.files, 2);
    assert.equal(loaded.skipped.length, 0);
    assert.ok(loaded.events.some((event) => event.source === "subagent:agent-a7e1"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("session-owner account and organization ids are dropped as metadata and never packed", async () => {
  const { home, lead } = claudeHome();
  try {
    const { events, stats } = await loadEvents([lead], {});
    const packed = packRequest({ rules: [], events });
    const sent = JSON.stringify(packed.messages);
    for (const id of [ACCOUNT, ORGANIZATION]) {
      assert.equal(JSON.stringify(events).includes(id), false);
      assert.equal(sent.includes(id), false);
    }
    // All four leading records are storage metadata, and the byte parts still add up.
    const leading = claudeLeadRecords().slice(0, 4);
    assert.equal(stats.dropped.metadata, leading.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0));
    const { total, structure, overcounted, ...parts } = stats.bytes;
    assert.equal(overcounted, 0);
    assert.equal(structure + Object.values(parts).reduce((sum, bytes) => sum + bytes, 0), total);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an OMP lead that opens with a title record finds the children in the directory named like it", async () => {
  const { home, project, lead, childDir } = ompHome();
  try {
    const entry = headerEntries(project).find((item) => item.path === lead);
    assert.equal(entry.format?.name, "omp");
    const expected = [join(childDir, "Reviewer.jsonl"), join(childDir, "__advisor.jsonl"), join(childDir, "changes.jsonl")].sort();
    assert.deepEqual(sessionChildren(lead, new Map()).map((item) => item.path), expected);
    assert.deepEqual(discoverSessionFiles(project).children.map((item) => item.path), expected);

    const found = await searchSessions({ search: "omp", homeDir: home, stdout: sink() });
    const runs = found.entries.find((item) => item.source.id === "omp").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].repository, "example-repo");
    // The advisor file is an OMP transcript and is read; changes.jsonl is a
    // storage file and is skipped, never parsed as a transcript.
    const loaded = await loadEvents([runInput(runs[0])], {});
    assert.equal(loaded.stats.files, 3);
    assert.deepEqual(loaded.skipped.map((file) => file.path), [join(childDir, "changes.jsonl")]);
    assert.ok(loaded.events.some((event) => event.source === "subagent:__advisor"));
    assert.ok(loaded.events.some((event) => event.source === "subagent:Reviewer"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("older shapes still work: an OMP lead opening with its session record and children under the session id", async () => {
  const home = mkdtempSync(join(tmpdir(), "asa-headers-"));
  try {
    const project = join(home, ".omp", "agent", "sessions", "-Users-you-GitHub-example-repo");
    mkdirSync(join(project, "sess_old"), { recursive: true });
    const lead = join(project, "2026-12-01T10-00-00_sess_old.jsonl");
    writeFileSync(lead, jsonl(ompRecords({ id: "sess_old", title: "Old", text: "old prompt" }).slice(1)));
    const child = join(project, "sess_old", "2026-12-01T10-01-00_sess_kid.jsonl");
    writeFileSync(child, jsonl(ompRecords({ id: "sess_kid", parentSession: lead, title: "Kid", text: "kid prompt" }).slice(1)));
    assert.deepEqual(sessionChildren(lead, new Map()).map((item) => item.path), [child]);
    const found = await searchSessions({ search: "omp", homeDir: home, stdout: sink() });
    const runs = found.entries.find((item) => item.source.id === "omp").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].children.length, 1);
    assert.equal(runs[0].repository, "example-repo");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the cwd is found when the first conversation record is too long to parse from the header", async () => {
  const home = mkdtempSync(join(tmpdir(), "asa-headers-"));
  try {
    const project = join(home, ".claude", "projects", "-Users-you-GitHub-example-repo");
    mkdirSync(project, { recursive: true });
    const records = claudeLeadRecords();
    records[4].message.content = "x".repeat(3 * 1024 * 1024);
    writeFileSync(join(project, `${SESSION}.jsonl`), jsonl(records));
    const found = await searchSessions({ search: "claude", homeDir: home, stdout: sink() });
    const runs = found.entries.find((item) => item.source.id === "claude").runs;
    assert.equal(runs[0].repository, "example-repo");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
