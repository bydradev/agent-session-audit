import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main, NO_TERMINAL } from "../src/cli.mjs";
import { formatRuns, searchSessions } from "../src/search.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;

function sink({ tty = false } = {}) {
  let text = "";
  return { isTTY: tty, write: (chunk) => (text += chunk), get text() { return text; } };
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

async function fakeSubq(findings = []) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      const id = `resp_${requests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, choices: [{ delta: { content: JSON.stringify({ findings }) } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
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

const KEY_ENV = { SUBQ_API_KEY: "test-key" };

test("no arguments without a terminal says how to run it and does not wait", async () => {
  const stdout = sink();
  const stderr = sink();
  const code = await Promise.race([
    main([], { stdout, stderr }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("main hung")), 2000)),
  ]);
  assert.equal(code, 2);
  assert.equal(stderr.text, NO_TERMINAL);
  assert.match(stderr.text, /--demo quick\|large/);
  assert.match(stderr.text, /--search/);
  assert.equal(stdout.text, "");
});

test("no arguments on a terminal opens the guided start; aborting sends nothing and removes the demo", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  try {
    const { ask, asked } = scripted("1", "1", "n");
    const stdout = sink();
    const code = await main([], { isTTY: true, ask, stdout, stderr: sink(), env: KEY_ENV, tmpDir: root });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /What would you like to audit\?\n  1\. A demo session \(invented, safe to share\)\n  2\. One of my own agent sessions/);
    assert.match(stdout.text, /Quick: about 20K tokens, about 1 minute/);
    assert.match(stdout.text, /Large: about 3\.2M tokens, with the 1M and 200K comparison, about 4 minutes/);
    assert.match(stdout.text, /About to send/);
    assert.match(stdout.text, /Tokens: [\d,]+ \(One request, estimated\)/);
    assert.match(stdout.text, /Aborted: nothing was sent/);
    assert.deepEqual(asked.map((question) => question.trim().slice(0, 14).trim()), ["Choose 1 or 2", "Choose 1 or 2", "Continue? [Y/n"]);
    assert.deepEqual(readdirSync(root), [], "the demo directory is removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a guided demo runs, shows progress and the summary, then asks to open, save and keep", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const subq = await fakeSubq();
  const spawned = [];
  const spawnImpl = (command, args) => {
    spawned.push({ command, args });
    return { on() {}, unref() {} };
  };
  try {
    const { ask, asked } = scripted("1", "1", "", "y", "n", "n");
    const stdout = sink();
    const code = await main(["--base-url", subq.baseUrl], {
      isTTY: true,
      ask,
      stdout,
      stderr: sink(),
      env: KEY_ENV,
      tmpDir: root,
      spawnImpl,
    });
    assert.equal(code, 0, stdout.text);
    assert.equal(subq.requests.length, 1);
    assert.match(asked[3], /Open the report in the browser\? \[Y\/n\]/);
    assert.match(asked[4], /Save the report as \[m\]arkdown, \[j\]son, \[b\]oth or \[n\]othing\?/);
    assert.match(asked[5], /Keep the demo files/);
    assert.equal(asked.length, 6);
    assert.match(stdout.text, /Reading the whole session +19\.5K tokens +done in \d+s +0 findings/);
    assert.match(stdout.text, /Result +no verified findings, 0 unverified/);
    assert.match(stdout.text, /One request, estimated/);
    assert.match(stdout.text, /110 +All calls, measured/);
    assert.match(stdout.text, /Report not saved\.\n/);
    const html = stdout.text.match(/HTML report: (.+)\n/)[1];
    assert.ok(existsSync(html));
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes(html));
    rmSync(dirname(html), { recursive: true, force: true });
    assert.deepEqual(readdirSync(root), []);
  } finally {
    subq.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("--demo quick twice in a row uses a fresh temporary directory each time", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const subq = await fakeSubq();
  try {
    const dirs = [];
    for (let run = 0; run < 2; run += 1) {
      const stdout = sink();
      const code = await main(["--demo", "quick", "--base-url", subq.baseUrl, "--format", "none"], {
        stdout,
        stderr: sink(),
        env: KEY_ENV,
        tmpDir: root,
      });
      assert.equal(code, 0, stdout.text);
      dirs.push(stdout.text.match(/demo session \(quick\) in (.+)\n/)[1]);
      assert.deepEqual(readdirSync(root), [], "removed after the run");
    }
    assert.notEqual(dirs[0], dirs[1]);
    assert.equal(subq.requests.length, 2);
    // The demo sets the repository and the commits itself: the rules and the diff are sent.
    assert.match(subq.requests[0].messages[1].content, /Never force-push shared branches/);
    assert.match(subq.requests[0].messages[1].content, /## Final diff/);

    const stdout = sink();
    await main(["--demo", "quick", "--keep-demo", "--base-url", subq.baseUrl, "--format", "none"], {
      stdout,
      stderr: sink(),
      env: KEY_ENV,
      tmpDir: root,
    });
    const kept = stdout.text.match(/Demo files kept in (.+)\n/)[1];
    assert.ok(existsSync(join(kept, "session.jsonl")));
  } finally {
    subq.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("--demo large runs the 200K and 1M comparison (dry run: packs, no call)", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  try {
    const stdout = sink();
    const code = await main(["--demo", "large", "--dry-run"], { stdout, stderr: sink(), env: {}, tmpDir: root });
    assert.equal(code, 0, stdout.text);
    const estimate = Number(stdout.text.match(/Pack: ([\d,]+) tokens \(One request, estimated\)/)[1].replace(/,/g, ""));
    assert.ok(estimate > 3_000_000 && estimate < 3_400_000, String(estimate));
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--demo checks its arguments and the key before generating anything", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  try {
    const stderr = sink();
    assert.equal(await main(["--demo", "huge"], { stdout: sink(), stderr, env: KEY_ENV, tmpDir: root }), 2);
    assert.match(stderr.text, /--demo must be quick or large/);
    const conflict = sink();
    assert.equal(await main(["--demo", "quick", "--repo", "."], { stdout: sink(), stderr: conflict, env: KEY_ENV, tmpDir: root }), 2);
    assert.match(conflict.text, /sets the repository and commits itself/);
    const noKey = sink();
    assert.equal(await main(["--demo", "quick"], { stdout: sink(), stderr: noKey, env: {}, tmpDir: root }), 2);
    assert.match(noKey.text, /SUBQ_API_KEY is not set/);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function ompSession(cwd, texts, start = "2026-03-01T10:00:00Z") {
  const t0 = Date.parse(start);
  const lines = [JSON.stringify({ type: "session", version: 3, id: "s", timestamp: start, cwd })];
  texts.forEach((text, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        timestamp: new Date(t0 + (index + 1) * 60_000).toISOString(),
        message: { role: index % 2 ? "assistant" : "user", content: [{ type: "text", text }] },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

test("sessions are listed largest first, with tokens, the fit flag and a mark over 1M", async () => {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  try {
    const project = join(home, ".omp", "agent", "sessions", "-work-proj");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "2026-01-01T00-00-00-000Z_small.jsonl"), ompSession("/work/small", ["hi", "ok"]));
    writeFileSync(join(project, "2026-01-02T00-00-00-000Z_big.jsonl"), ompSession("/work/big", ["x".repeat(3_300_000), "ok"]));
    writeFileSync(join(project, "2026-01-03T00-00-00-000Z_mid.jsonl"), ompSession("/work/mid", ["y".repeat(40_000), "ok"]));
    const stdout = sink();
    const found = await searchSessions({ search: "omp", homeDir: home, maxContext: 1_050_000, stdout });
    const rows = stdout.text.split("\n").filter((line) => /^ +\d+\. /.test(line));
    assert.equal(rows.length, 3);
    assert.match(rows[0], /^ +1\. +\d{4}-\d\d-\d\d  OMP +big +1\.03M \* +may not fit$/);
    assert.match(rows[1], /^ +2\. .* mid +12\.6K +fits$/);
    assert.match(rows[2], /^ +3\. .* small +\d+ +fits$/);
    assert.match(stdout.text, /1,050,000 limit/);
    assert.match(stdout.text, /\* over 1M tokens/);
    assert.match(stdout.text, /3 session\(s\), 1 over 1M tokens/);
    assert.match(stdout.text, /estimated from file size/);
    // Without a terminal the largest is chosen; the listing never shows the full cwd.
    assert.equal(found.selected[0].repository, "big");
    assert.equal(found.selected[0].long, true);
    assert.equal(found.selected[0].fits, false);
    assert.doesNotMatch(stdout.text, /\/work\/big/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("formatRuns marks long sessions and says how many are not shown", () => {
  const run = (tokens, fits) => ({ tokens, fits, long: tokens > 1_000_000, label: "Claude Code", repository: "r", mtimeMs: 0 });
  const text = formatRuns([run(2_500_000, true), run(900_000, true)], { maxContext: 4_000_000, hidden: 3 });
  assert.match(text, /4M limit/);
  assert.match(text, /1\. +1970-01-01  Claude Code +r +2\.5M \* +fits/);
  assert.match(text, /2\. .* 900K +fits/);
  assert.match(text, /… 3 smaller session\(s\) not shown/);
  assert.match(text, /\* over 1M tokens/);
  assert.doesNotMatch(formatRuns([run(10, true)]), /over 1M tokens/);
});

function gitRepo() {
  const repo = mkdtempSync(join(tmpdir(), "guided-repo-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (args, date) =>
    execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      env: date ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : env,
    }).trim();
  git(["init", "-q", "--initial-branch=main"]);
  writeFileSync(join(repo, "AGENTS.md"), "Run the tests.\n");
  git(["add", "."]);
  git(["commit", "-qm", "chore: start"], "2026-03-01T09:00:00Z");
  const base = git(["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "a.txt"), "change\n");
  git(["add", "."]);
  git(["commit", "-qm", "feat: the session's work"], "2026-03-01T10:02:30Z");
  const head = git(["rev-parse", "HEAD"]);
  return { repo, base, head };
}

function homeWithSession(cwd, texts) {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-work-proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "2026-03-01T10-00-00-000Z_s.jsonl"), ompSession(cwd, texts));
  return home;
}

test("own session: the repository, base and head are worked out from the session and confirmed", async () => {
  const { repo, base, head } = gitRepo();
  const home = homeWithSession(repo, ["fix it", `Committed: [main ${head.slice(0, 7)}] feat: the session's work`, "thanks"]);
  try {
    const { ask, asked } = scripted("2", "y", "n", "n", "n", "n", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(asked[6], /Use these\? \[Y\/n\]/);
    assert.match(stdout.text, /Repository  .*guided-repo-.*\(the session's working directory\)/);
    assert.match(stdout.text, new RegExp(`Base        ${base.slice(0, 7)}  chore: start  \\(the last commit before the session started\\)`));
    assert.match(stdout.text, new RegExp(`Head        ${head.slice(0, 7)}  feat: the session's work  \\(the newest commit made during the session that the transcript names\\)`));
    // The confirmed range is what is packed: rules from the repository and the diff.
    assert.match(stdout.text, /Rules: \d+ bytes from 1 file/);
    assert.match(stdout.text, /Diff: \d+ bytes over 1 file/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: the base and head can be changed, and an unknown commit is asked again", async () => {
  const { repo, base } = gitRepo();
  const home = homeWithSession(repo, ["no hashes here"]);
  try {
    // Use these? no; repository: keep; base: the start commit; head: a typo, then HEAD.
    const { ask, asked } = scripted("2", "y", "n", "n", "n", "n", "n", "", base.slice(0, 7), "nope", "HEAD");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(asked[7], /Repository path, or none \[/);
    assert.match(asked[8], /Base commit/);
    assert.match(asked[9], /Head commit/);
    assert.match(stdout.text, /Not a commit in .*: nope/);
    assert.match(asked[10], /Head commit/);
    assert.match(stdout.text, /Diff: \d+ bytes over 1 file/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("after an interactive run it asks to open the report and what to save", async () => {
  const subq = await fakeSubq();
  const cwd = mkdtempSync(join(tmpdir(), "guided-cwd-"));
  const previous = process.cwd();
  const spawned = [];
  try {
    process.chdir(cwd);
    const { ask, asked } = scripted("", "n", "m");
    const stdout = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl], {
      isTTY: true,
      ask,
      stdout,
      stderr: sink(),
      env: KEY_ENV,
      spawnImpl: (...args) => spawned.push(args),
    });
    assert.equal(code, 0, stdout.text);
    assert.deepEqual(asked.map((question) => question.split(/[?[]/)[0].trim()), ["Continue", "Open the report in the browser", "Save the report as"]);
    assert.equal(spawned.length, 0);
    assert.doesNotMatch(stdout.text, /HTML report:/);
    assert.ok(existsSync(join(cwd, "audit-report", "audit.md")));
    assert.equal(existsSync(join(cwd, "audit-report", "audit.json")), false);
  } finally {
    process.chdir(previous);
    subq.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("--quiet prints only the one-line summary, with both token labels", async () => {
  const subq = await fakeSubq();
  try {
    const stdout = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--quiet", "--format", "none"], {
      stdout,
      stderr: sink(),
      env: KEY_ENV,
    });
    assert.equal(code, 0);
    assert.match(
      stdout.text,
      /^no verified findings; One request, estimated: [\d,]+ tokens; All calls, measured: 110 tokens; \$0\.00; [\d.]+ s; 0 unverified\n/,
    );
    assert.doesNotMatch(stdout.text, /Reading the whole session/);
  } finally {
    subq.close();
  }
});
