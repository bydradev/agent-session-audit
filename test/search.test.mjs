import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, parseArgs } from "../src/cli.mjs";
import { CLI_SOURCES, hasParser, searchSessions, unsupportedLine } from "../src/search.mjs";
import { buildEvents } from "../src/events.mjs";
import { parseTranscriptFile } from "../src/transcripts/index.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;

function sink() {
  let text = "";
  return {
    write: (chunk) => (text += chunk),
    get text() {
      return text;
    },
  };
}

function scripted(...answers) {
  const queue = [...answers];
  const asked = [];
  const ask = async (question) => {
    asked.push(question);
    return queue.shift() ?? "";
  };
  return { ask, asked };
}

function ompTranscript(cwd, text = "invented") {
  return [
    JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp: "2026-01-01T00:00:00Z", cwd }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:01Z",
      message: { role: "user", content: [{ type: "text", text: `${text} prompt` }] },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:02Z",
      message: { role: "assistant", content: [{ type: "text", text: `${text} answer` }] },
    }),
  ].join("\n") + "\n";
}

// An invented home with one OMP run (a lead and a subagent) and a Claude project.
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "audit-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-Users-test-proj");
  mkdirSync(join(project, "session-1"), { recursive: true });
  writeFileSync(join(project, "2026-01-01T00-00-00-000Z_session-1.jsonl"), ompTranscript("/work/proj"));
  writeFileSync(join(project, "session-1", "child.jsonl"), ompTranscript("/work/proj", "child"));
  const claude = join(home, ".claude", "projects", "-Users-test-other");
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, "abc.jsonl"), ompTranscript("/work/other", "claude"));
  const codex = join(home, ".codex", "sessions", "2026", "01", "01");
  const codexNextDay = join(home, ".codex", "sessions", "2026", "01", "02");
  mkdirSync(codex, { recursive: true });
  mkdirSync(codexNextDay, { recursive: true });
  writeFileSync(
    join(codex, "rollout-parent.jsonl"),
    `${JSON.stringify({ type: "session_meta", payload: { id: "thread_p", cwd: "/work/codexproj", timestamp: "2026-01-01T00:00:00Z" } })}\n`,
  );
  writeFileSync(
    join(codexNextDay, "rollout-child.jsonl"),
    `${JSON.stringify({ type: "session_meta", payload: { id: "thread_c", parent_thread_id: "thread_p", cwd: "/work/codexproj" } })}\n`,
  );
  // Deterministic selection: the OMP lead is the newest direct file.
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(project, "2026-01-01T00-00-00-000Z_session-1.jsonl"), future, future);
  mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  return home;
}

test("new flags parse", () => {
  const options = parseArgs(["--search", "all", "--yes", "--format", "json"]);
  assert.equal(options.search, "all");
  assert.equal(options.yes, true);
  assert.equal(options.format, "json");
  assert.equal(options.outGiven, false);
  assert.equal(options.outDir, "audit-report");
  assert.equal(parseArgs(["--out", "x"]).outGiven, true);
  assert.throws(() => parseArgs(["--format", "pdf"]), /--format/);
});

test("--search all searches the CLIs with a parser and says once which are not supported", async () => {
  const home = fakeHome();
  const stdout = sink();
  try {
    const found = await (await import("../src/search.mjs")).searchSessions({
      search: "all",
      homeDir: home,
      maxContext: 4_000_000,
      stdout,
    });
    const text = stdout.text;
    // Derived from the registered formats, so a parser PR landing first does
    // not turn main red when this branch merges.
    for (const source of CLI_SOURCES) {
      if (hasParser(source.id)) assert.match(text, new RegExp(`^${source.label}$`, "m"), source.label);
      else assert.doesNotMatch(text, new RegExp(`^${source.label}( \\(.*\\))?$`, "m"), source.label);
    }
    for (const label of ["OMP", "Claude Code", "Codex"]) assert.match(text, new RegExp(`^${label}$`, "m"), label);
    const line = unsupportedLine();
    assert.equal(line, "OpenCode and Antigravity sessions are not supported yet.");
    // Once, after the list of what was found and before the session chosen.
    assert.equal(text.split(line).length - 1, 1);
    assert.ok(text.indexOf(line) > text.indexOf("Codex\n  1 session(s)"));
    assert.ok(text.indexOf(line) < text.indexOf("Sessions found, newest first"));
    assert.doesNotMatch(text, /not yet supported|opencode|antigravity|database/);
    assert.deepEqual(found.entries.map((entry) => entry.source.id), ["omp", "claude", "codex"]);
    assert.match(text, /proj/);
    // Without a terminal nothing is picked: every session is listed with its
    // lead file and subagent count, and none is audited.
    assert.doesNotMatch(text, /Auditing the newest session/);
    assert.equal(found.reason, "listed");
    assert.deepEqual(found.selected, []);
    assert.deepEqual(found.inputs, []);
    assert.match(text, /^  \d{4}-\d{2}-\d{2}  OMP  proj  ~\/\S+\.jsonl  \(\+1 subagent file\)$/m);
    // A Codex parent selected from search carries its parent_thread_id child.
    const codex = found.entries.find((entry) => entry.source.id === "codex");
    assert.equal(codex.runs.length, 1);
    assert.equal(codex.runs[0].children.length, 1);
    const claude = found.entries.find((entry) => entry.source.id === "claude");
    assert.equal(claude.searched, true);
    assert.equal(claude.runs.length, 1);
    assert.equal(claude.runs[0].supported, hasParser("claude"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the listing shortens paths under a home given with trailing slashes", async () => {
  const home = fakeHome();
  const stdout = sink();
  try {
    await (await import("../src/search.mjs")).searchSessions({ search: "omp", homeDir: `${home}///`, maxContext: 4_000_000, stdout });
    assert.match(stdout.text, /^  \d{4}-\d{2}-\d{2}  OMP  proj  ~\/\S+\.jsonl/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search naming an unsupported CLI says so once and searches the supported ones it names", async () => {
  const home = fakeHome();
  try {
    const line = "OpenCode and Antigravity sessions are not supported yet.\n";
    const mixed = sink();
    const found = await searchSessions({ search: "antigravity,omp", homeDir: home, stdout: mixed });
    assert.equal(mixed.text.split(line).length - 1, 1);
    assert.deepEqual(found.entries.filter((entry) => entry.searched).map((entry) => entry.source.id), ["omp"]);
    assert.match(mixed.text, /Sessions found, newest first:\n.*proj/);
    assert.equal(found.reason, "listed");
    assert.doesNotMatch(mixed.text, /^(OpenCode|Antigravity)$/m);

    // Only supported CLIs named: no line.
    const supported = sink();
    await searchSessions({ search: "omp,codex", homeDir: home, stdout: supported });
    assert.doesNotMatch(supported.text, /not supported/);

    // Only unsupported CLIs named: the line, then nothing to audit.
    const alone = sink();
    const none = await searchSessions({ search: "opencode", homeDir: home, stdout: alone });
    assert.equal(alone.text.split(line).length - 1, 1);
    assert.equal(none.reason, "none-found");
    assert.deepEqual(none.inputs, []);
    assert.ok(none.entries.every((entry) => !entry.searched));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search opencode alone: on a terminal it ends as when no sessions are found; without one, as before", async () => {
  const home = fakeHome();
  try {
    const { ask, asked } = scripted();
    const stdout = sink();
    const code = await main(["--search", "opencode", "--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 2);
    assert.equal(asked.length, 0);
    assert.match(stdout.text, /OpenCode and Antigravity sessions are not supported yet\.\n/);
    assert.match(stdout.text, /No sessions found in the folders searched/);

    const plain = sink();
    const stderr = sink();
    const codePlain = await main(["--search", "antigravity", "--dry-run"], { homeDir: home, stdout: plain, stderr, env: {} });
    assert.equal(codePlain, 2);
    assert.match(plain.text, /OpenCode and Antigravity sessions are not supported yet\.\n/);
    assert.match(stderr.text, /no session files given/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("interactive: a yes searches a CLI and a no does not", async () => {
  const home = fakeHome();
  try {
    // "2": one of my own sessions, then one question per CLI.
    const yes = scripted("2", "y", "n", "n", "1");
    const stdout = sink();
    const code = await main(["--dry-run"], {
      isTTY: true,
      ask: yes.ask,
      homeDir: home,
      stdout,
      stderr: sink(),
      env: {},
    });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /proj/);
    assert.match(stdout.text, /Session: 2 files, /);
    // The guided choice, three CLI questions, the session (no default, so
    // its number is typed), then the repository check
    // (the session's /work/proj is not a repository here, so it asks for a path).
    assert.match(yes.asked[0], /Choose 1 or 2/);
    assert.match(yes.asked[1], /OMP/);
    assert.match(yes.asked[2], /Claude Code/);
    assert.match(yes.asked[3], /Codex/);
    // Not asked about the CLIs without a parser; one line says so instead,
    // after the list of what was found.
    assert.equal(yes.asked[4], "1 session found. Type 1 to audit it, or q to quit: ");
    assert.match(yes.asked[5], /Repository path/);
    assert.ok(yes.asked.every((question) => !/OpenCode|Antigravity/.test(question)));
    const line = "OpenCode and Antigravity sessions are not supported yet.\n";
    assert.equal(stdout.text.split(line).length - 1, 1);
    assert.ok(stdout.text.indexOf(line) > stdout.text.indexOf("Session runs\n"));
    assert.ok(stdout.text.indexOf(line) < stdout.text.indexOf("Auditing: "));

    const no = scripted("2", "n", "n", "n");
    const stdoutNo = sink();
    const stderrNo = sink();
    const codeNo = await main(["--dry-run"], {
      isTTY: true,
      ask: no.ask,
      homeDir: home,
      stdout: stdoutNo,
      stderr: stderrNo,
      env: {},
    });
    // Guided: no usage error, a message that says what to do next.
    assert.equal(codeNo, 2);
    assert.doesNotMatch(stdoutNo.text, /proj/);
    assert.match(stdoutNo.text, /not searched/);
    assert.match(stdoutNo.text, /No sessions found in the folders searched\. Run agent-session-audit again and choose the demo/);
    assert.equal(stderrNo.text, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the pre-audit confirmation shows the request and can abort with exit 0", async () => {
  const stdout = sink();
  const { ask, asked } = scripted("n");
  const code = await main([FIXTURE, "--base-url", "http://127.0.0.1:1/v1"], {
    isTTY: true,
    ask,
    stdout,
    stderr: sink(),
    env: { SUBQ_API_KEY: "test-key" },
  });
  assert.equal(code, 0);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Continue/);
  assert.match(stdout.text, /About to send/);
  assert.match(stdout.text, /Files:/);
  assert.match(stdout.text, /Events:/);
  assert.match(stdout.text, /Tokens:/);
  assert.match(stdout.text, /Rules:/);
  assert.match(stdout.text, /Diff:/);
  assert.match(stdout.text, /fits/);
  assert.match(stdout.text, /Aborted: nothing was sent/);
});

test("a non-TTY run does not hang and does not search", async () => {
  const stdout = sink();
  const stderr = sink();
  const code = await Promise.race([
    main(["--dry-run"], { stdout, stderr }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("main hung")), 2000)),
  ]);
  assert.equal(code, 2);
  assert.match(stderr.text, /No terminal: not searching/);
  assert.match(stderr.text, /no session files/);
});

async function fakeSubq(findings) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const content = JSON.stringify({ findings });
      const id = `resp_${requests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, choices: [{ delta: { content } }] })}\n\n`);
      response.write(
        `data: ${JSON.stringify({ id, choices: [], usage: findings.length ? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } : { prompt_tokens: 100, completion_tokens: 1500, total_tokens: 1600 } })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const { events } = buildEvents([
  { path: FIXTURE, source: "lead", records: parseTranscriptFile(FIXTURE).records },
]);
const first = events[0];
const finding = {
  type: "rule_break",
  severity: "major",
  rule: "Do not skip the check",
  evidence: [{ event_id: first.id, quote: first.text.slice(0, Math.min(40, first.text.length)) }],
  missing_check: "",
  explanation: "The event shows it.",
};

test("--yes and --format run without prompts and control what is saved", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const subq = await fakeSubq([finding]);
  const asked = [];
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--yes", "--format", "none", "--out", out], {
      isTTY: true,
      ask: async (question) => {
        asked.push(question);
        return "";
      },
      stdout,
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1, stdout.text);
    assert.equal(asked.length, 0);
    assert.match(stdout.text, /Findings/);
    assert.match(stdout.text, /1\. major +rule_break: Do not skip the check/);
    assert.match(stdout.text, /Report not saved \(--format none\)/);
    assert.equal(existsSync(join(out, "audit.md")), false);
    assert.equal(existsSync(join(out, "audit.json")), false);

    const codeJson = await main([FIXTURE, "--base-url", subq.baseUrl, "--yes", "--format", "json", "--out", out], {
      isTTY: true,
      ask: async (question) => {
        asked.push(question);
        return "";
      },
      stdout: sink(),
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(codeJson, 1);
    assert.equal(asked.length, 0);
    assert.equal(existsSync(join(out, "audit.md")), false);
    assert.equal(existsSync(join(out, "audit.json")), true);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("without a terminal a finished audit writes both reports, as before", async () => {
  const subq = await fakeSubq([]);
  const cwd = mkdtempSync(join(tmpdir(), "audit-cwd-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    const stdout = sink();
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl], {
      stdout,
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /Report: .*audit\.md and .*audit\.json/);
    assert.equal(existsSync(join(cwd, "audit-report", "audit.md")), true);
    assert.equal(existsSync(join(cwd, "audit-report", "audit.json")), true);
  } finally {
    process.chdir(previous);
    subq.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("top findings are redacted before they reach the terminal", async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  const leaked = "sk-abcdefghijklmnopqrstuvwxyz012345";
  const subq = await fakeSubq([{ ...finding, rule: `the key ${leaked} appears` }]);
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--yes", "--format", "none", "--out", out], {
      stdout,
      stderr: sink(),
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1);
    assert.match(stdout.text, /1\. major +rule_break: the key/);
    assert.equal(stdout.text.includes(leaked), false);
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test("an unsafe session id taken from a file name is never scanned and does not break the search", async () => {
  const home = mkdtempSync(join(tmpdir(), "search-home-"));
  try {
    const project = join(home, ".omp", "agent", "sessions", "-proj");
    mkdirSync(project, { recursive: true });
    // ".." from the name must not become a directory to scan.
    writeFileSync(join(project, "2026-01-01T00-00-00-000Z_...jsonl"), readFileSync(FIXTURE));
    // A name with a space is not a safe path segment either (R1-09).
    writeFileSync(join(project, "my run_abc.jsonl"), readFileSync(FIXTURE));
    mkdirSync(join(project, "my run_abc"));
    writeFileSync(join(project, "my run_abc", "Child.jsonl"), readFileSync(FIXTURE));
    const { searchSessions } = await import("../src/search.mjs");
    const { sessionChildren } = await import("../src/transcripts/index.mjs");
    const found = await searchSessions({ search: "omp", homeDir: home, maxContext: 4_000_000, stdout: sink() });
    assert.equal(found.reason, "listed");
    assert.equal(found.entries[0].runs.length, 2);
    assert.deepEqual(sessionChildren(join(project, "2026-01-01T00-00-00-000Z_...jsonl")), []);
    assert.deepEqual(sessionChildren(join(project, "my run_abc.jsonl")), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
