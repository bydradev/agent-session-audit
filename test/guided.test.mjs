import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main, NO_TERMINAL } from "../src/cli.mjs";
import { createPacer } from "../src/pace.mjs";
import { formatRuns, searchSessions, sessionQuestion } from "../src/search.mjs";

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
      response.write(`data: ${JSON.stringify({ id, choices: [], usage: findings.length ? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } : { prompt_tokens: 100, completion_tokens: 6000, total_tokens: 6100 } })}\n\n`);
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
    assert.match(stdout.text, /Tokens: about [\d.]+[KM]? across all calls, estimated; about [\d.]+[KM]? if every call needs a repair call \(input only\)\n +[\d,]+ \(One request, estimated\); limit 4,000,000 per request - fits/);
    assert.match(stdout.text, /Aborted: nothing was sent/);
    assert.deepEqual(asked.map((question) => question.trim().slice(0, 14).trim()), ["Choose 1 or 2", "Choose 1 or 2", "Continue? [Y/n"]);
    assert.deepEqual(readdirSync(root), [], "the demo directory is removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the demo chosen at the guided start refuses PR text, so nothing of the person's own is sent", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const subq = await fakeSubq();
  try {
    const prFile = join(root, "private-pr.md");
    writeFileSync(prFile, "private PR text\n");
    for (const flags of [["--pr-file", prFile], ["--pr-title", "Private title"], ["--pr-body", "Private body"]]) {
      const { ask } = scripted("1", "1", "y");
      const stderr = sink();
      const code = await main([...flags, "--base-url", subq.baseUrl, "--format", "none"], { isTTY: true, ask, stdout: sink(), stderr, env: KEY_ENV, tmpDir: root });
      assert.equal(code, 2, stderr.text);
      assert.match(stderr.text, new RegExp(`drop ${flags[0]}`));
      assert.equal(subq.requests.length, 0, "nothing is sent");
      assert.deepEqual(readdirSync(root), ["private-pr.md"], "no demo directory is left");
    }
  } finally {
    subq.close();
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
    assert.match(asked[3], /Open the report in your browser\? \[Y\/n\]/);
    assert.match(asked[4], /Save the report as \[m\]arkdown, \[j\]son, \[b\]oth or \[n\]othing\?/);
    assert.match(asked[5], /Keep the demo files/);
    assert.equal(asked.length, 6);
    assert.match(stdout.text, /Reading the whole session +19\.5K tokens +done in \d+s +0 findings reported/);
    assert.match(stdout.text, /Result +no verified findings, 0 unverified/);
    assert.match(stdout.text, /One request, estimated/);
    assert.match(stdout.text, /6,100 +All calls, measured/);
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

test("--demo large runs the whole session, then the 1M cut, then the 200K cut against the server", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const subq = await fakeSubq();
  try {
    const stdout = sink();
    // A fake server answers at once, so the three requests (about 4.4M
    // estimated tokens) fall in one minute: a pacer with a fake clock keeps
    // the test from really waiting.
    let clock = 0;
    const pacer = createPacer({ now: () => clock, sleep: async (ms) => { clock += ms; } });
    const code = await main(["--demo", "large", "--base-url", subq.baseUrl, "--format", "none"], {
      stdout,
      stderr: sink(),
      env: KEY_ENV,
      tmpDir: root,
      pacer,
    });
    assert.equal(code, 0, stdout.text);
    // Regression: a dry run returned before the comparison, so it was never exercised.
    assert.equal(subq.requests.length, 3);
    const sizes = subq.requests.map((request) => request.messages[1].content.length);
    assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2], `full, then 1M, then 200K: ${sizes}`);
    assert.match(stdout.text, /Savant calls \(sizes: one request, estimated\)/);
    assert.match(stdout.text, /Reading the whole session +3\.\d\dM tokens +done in/);
    assert.match(stdout.text, /Reading the first 200K .* done in/);
    assert.match(stdout.text, /Reading the first 1M .* done in/);
    assert.match(stdout.text, /Found at each context size  \(sizes: one request, estimated\)/);
    // The server reports no findings, so the sizes are on the progress lines, not on bars.
    assert.match(stdout.text, /Reading the whole session +3\.\d\dM tokens/);
    assert.match(stdout.text, /Reading the first 1M +1\.\d\dM tokens/);
    assert.match(stdout.text, /Reading the first 200K +2\d\dK tokens/);
    assert.match(stdout.text, /No whole-session findings, so none for a cut to keep\./);
    assert.match(stdout.text, /18,300 +All calls, measured/);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    subq.close();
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

function metadataPadding(bytes) {
  // Storage records the parser drops: they count in the file size only.
  const line = JSON.stringify({ type: "custom", data: "m".repeat(9_000) });
  return `${Array.from({ length: Math.ceil(bytes / line.length) }, () => line).join("\n")}\n`;
}

function listingHome() {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-Users-you-work");
  mkdirSync(project, { recursive: true });
  const write = (name, text, day) => {
    const file = join(project, `2026-01-0${day}T00-00-00-000Z_${name}.jsonl`);
    writeFileSync(file, text);
    const when = new Date(Date.UTC(2026, 0, day));
    utimesSync(file, when, when);
  };
  write("small", ompSession("/Users/you/work/small", ["hi", "ok"]), 4);
  write("big", ompSession("/Users/you/work/big", ["x".repeat(3_300_000), "ok"]), 1);
  write("mid", ompSession("/Users/you/work/mid", ["y".repeat(40_000), "ok"]), 2);
  // 3.6 MB of metadata around a short conversation: about 1.1M tokens by
  // file size, but about 1.5K tokens once the metadata is dropped.
  write("padded", ompSession("/Users/you/work/padded", ["s".repeat(4000)]) + metadataPadding(3_600_000), 3);
  return home;
}

test("listed sizes come from the parsers: large first, with fits, may not fit, over and a mark over 1M", async () => {
  const home = listingHome();
  try {
    const stdout = sink();
    // On a terminal: list, then pick #1 (the largest).
    const found = await searchSessions({
      search: "omp",
      homeDir: home,
      maxContext: 1_050_000,
      stdout,
      prompter: { ask: async () => "1", say: () => {} },
    });
    const rows = stdout.text.split("\n").filter((line) => /^ +\d+\. /.test(line));
    assert.equal(rows.length, 4);
    // Packs to about 1.03M: over a 1,050,000 limit less the response reserve.
    assert.match(rows[0], /^ +1\. +2026-01-01  OMP +big +1\.03M \* +over$/);
    assert.match(rows[1], /^ +2\. +2026-01-02  OMP +mid +1[23](\.\d)?K +fits$/);
    // Regression: 1.1M tokens by file size used to read "may not fit" and get
    // the over-1M mark; parsed, it is about 1.5K tokens and fits.
    assert.match(rows[2], /^ +3\. +2026-01-03  OMP +padded +1\.\dK +fits$/);
    assert.match(rows[3], /^ +4\. .* small +\d+ +fits$/);
    assert.match(stdout.text, /^ +# +date +CLI +repository +size +fits the 1,050,000 limit\?$/m);
    assert.match(stdout.text, /size: estimated tokens of one request, from the transcript/);
    assert.match(stdout.text, /\* over 1M tokens/);
    assert.match(stdout.text, /4 session\(s\)/);
    // The chosen line has no token figure that could contradict the request preview.
    assert.equal(found.selected[0].repository, "big");
    assert.match(stdout.text, /Auditing: 2026-01-01  OMP  big\n/);
    assert.doesNotMatch(stdout.text, /\/Users\/you\/work/);
    // The listing pass kept the clues for working out base and head.
    assert.equal(typeof found.selected[0].clues.start, "number");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a session close to the limit may not fit, and one too large to parse gets a rough size", async () => {
  const home = listingHome();
  try {
    const { estimateRun } = await import("../src/search.mjs");
    const found = await searchSessions({ search: "omp", homeDir: home, maxContext: 4_000_000, stdout: sink() });
    const big = found.entries[0].runs.find((run) => run.repository === "big");
    // About 1.03M tokens against a limit of 1,150,000 less the reserve: inside the 5% margin.
    const close = estimateRun({ ...big, estimated: null }, { maxContext: 1_150_000 });
    assert.equal(close.fit, "may not fit");
    assert.equal(estimateRun({ ...big, estimated: null }, { maxContext: 4_000_000 }).fit, "fits");
    const huge = estimateRun({ ...big, estimated: null, bytes: 300 * 1024 * 1024, fileTokens: 98_000_000 }, { maxContext: 4_000_000 });
    assert.equal(huge.estimated, "rough");
    assert.equal(huge.fit, "may not fit");
    assert.equal(huge.long, true);
    assert.match(formatRuns([huge]), /~34\.3M \* +may not fit/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("formatRuns marks long sessions, continues numbering on later pages and cleans control characters", () => {
  const run = (tokens, fit) => ({ tokens, fit, estimated: "parsed", long: tokens > 1_000_000, label: "Claude Code", repository: "r", mtimeMs: 0 });
  const text = formatRuns([run(2_500_000, "fits"), run(900_000, "fits")], { maxContext: 4_000_000, hidden: 3 });
  assert.match(text, /4M limit/);
  assert.match(text, /1\. +1970-01-01  Claude Code +r +2\.5M \* +fits/);
  assert.match(text, /2\. .* 900K +fits/);
  assert.match(text, /… 3 smaller session\(s\) not shown yet/);
  assert.match(text, /\* over 1M tokens/);
  assert.doesNotMatch(formatRuns([run(10, "fits")]), /over 1M tokens/);
  const page = formatRuns([run(10, "over")], { offset: 20, header: false });
  assert.match(page, /^ +21\. .* over$/m);
  assert.doesNotMatch(page, /est\. tokens/);
  const hostile = formatRuns([{ ...run(10, "fits"), repository: "evil\x1b]0;title\x07\x1b[31mred\x9b" }]);
  assert.doesNotMatch(hostile, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.match(hostile, /evil\]0;title\[31mred/);
  // A crafted cwd cannot forge a row (newline, tab) or show a secret.
  const forged = formatRuns([{ ...run(10, "fits"), repository: "a\n 99.  2026-01-01  forged\tsk-abcdefghijklmnopqrstuvwxyz0123" }], { homeDir: "/Users/you" });
  assert.equal(forged.split("\n").filter((line) => /^ +\d+\. /.test(line)).length, 1);
  assert.doesNotMatch(forged, /sk-abcdefghijklmnop/);
});

test("the session question says how many were found and shown, and offers m only when more remain", () => {
  assert.equal(
    sessionQuestion({ total: 57, shown: 20 }),
    "57 sessions found, showing the 20 largest. Type a number (1-20) to audit that session, m to show the next 20, or q to quit: ",
  );
  assert.equal(
    sessionQuestion({ total: 57, shown: 40 }),
    "57 sessions found, showing the 40 largest. Type a number (1-40) to audit that session, m to show the next 17, or q to quit: ",
  );
  assert.equal(sessionQuestion({ total: 57, shown: 57 }), "57 sessions found, showing all 57. Type a number (1-57) to audit that session, or q to quit: ");
  assert.equal(sessionQuestion({ total: 5, shown: 5 }), "5 sessions found. Type a number (1-5) to audit that session, or q to quit: ");
  assert.equal(sessionQuestion({ total: 1, shown: 1 }), "1 session found. Type 1 to audit it, or q to quit: ");
});

test("the session list has a header row, colours sizes over 1M and dims the footnotes, only with colour", async () => {
  const { createStyle } = await import("../src/terminal.mjs");
  const run = (extra) => ({ tokens: 10, fit: "fits", estimated: "parsed", long: false, label: "OMP", repository: "r", mtimeMs: 0, ...extra });
  const rows = [run({ tokens: 2_500_000, long: true }), run({ fit: "may not fit" })];
  const colour = formatRuns(rows, { style: createStyle({ isTTY: true }, {}) });
  assert.match(colour, /^\x1b\[1m +# +date +CLI +repository +size +fits the 4M limit\?\x1b\[22m$/m);
  assert.match(colour, /^ +1\. .* \x1b\[33m2\.5M \*\x1b\[39m  fits$/m);
  assert.doesNotMatch(colour.split("\n").find((line) => / 2\. /.test(line)), /\x1b/, "sizes up to 1M are not coloured");
  for (const line of colour.split("\n").filter((text) => /over 1M tokens:|size:|may not fit:|before anything/.test(text))) {
    assert.match(line, /^\x1b\[2m.*\x1b\[22m$/, line);
  }
  // Without colour the columns line up exactly as with it, and there are no escape codes.
  const strip = (text) => text.replace(/\x1b\[\d+m/g, "");
  for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
    assert.equal(formatRuns(rows, { style: createStyle({ isTTY: true }, env) }), strip(colour));
  }
  assert.equal(formatRuns(rows, { style: createStyle({ isTTY: false }, {}) }), strip(colour));
  assert.equal(formatRuns(rows), strip(colour));
});

test("formatRuns prints only the footnotes that apply to the rows on the page", () => {
  const run = (extra) => ({ tokens: 10, fit: "fits", estimated: "parsed", long: false, label: "OMP", repository: "r", mtimeMs: 0, ...extra });
  const plain = formatRuns([run()]);
  assert.match(plain, /size: estimated tokens of one request/);
  assert.doesNotMatch(plain, /^  \* over 1M/m);
  assert.doesNotMatch(plain, /may not fit:/);
  assert.doesNotMatch(plain, /~: a rough estimate/);
  const mixed = formatRuns([run({ tokens: 2_000_000, long: true }), run({ fit: "may not fit" }), run({ estimated: "rough" })]);
  assert.match(mixed, /^  \* over 1M tokens/m);
  assert.match(mixed, /may not fit: close to the limit/);
  assert.match(mixed, /~: a rough estimate from the file size\./);
  // A later page has no column note, but its own rows' footnotes.
  const later = formatRuns([run({ estimated: "rough" })], { header: false, offset: 20 });
  assert.doesNotMatch(later, /size: estimated tokens/);
  assert.match(later, /^ +# +date +CLI +repository +size +fits the 4M limit\?$/m, "every page has the header row");
  assert.match(later, /~: a rough estimate/);
  assert.doesNotMatch(later, /may not fit:/);
});

function gitRepo({ headSubject = "feat: the session's work", agents = "Run the tests.\n" } = {}) {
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
  writeFileSync(join(repo, "AGENTS.md"), agents);
  git(["add", "."]);
  git(["commit", "-qm", "chore: start"], "2026-03-01T09:00:00Z");
  const base = git(["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "a.txt"), "change\n");
  git(["add", "."]);
  git(["commit", "-qm", headSubject], "2026-03-01T10:02:30Z");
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

test("own session: a session larger than a cut asks whether to compare before the preview, and the preview counts every call", async () => {
  const subq = await fakeSubq();
  // About 290K tokens: larger than the 200K cut, smaller than the 1M cut.
  const home = homeWithSession("/Users/you/work/none", ["x".repeat(900_000), "ok"]);
  try {
    for (const [answer, requests] of [["y", /Requests: 2 \(the whole session, then cut to 200K; no cut to 1M/], ["n", /Requests: 1 \(the whole session\)/]]) {
      const asked = [];
      const ask = async (question, options) => {
        asked.push({ question, options });
        return ["2", "y", "n", "n", "1", "", answer, "n"][asked.length - 1] ?? "";
      };
      const stdout = sink();
      const code = await main(["--base-url", subq.baseUrl, "--format", "none"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: KEY_ENV });
      assert.equal(code, 0, stdout.text);
      const compareAt = asked.findIndex((item) => /Also compare/.test(item.question));
      assert.equal(asked[compareAt].question, "  Also compare with shorter reads (the first 200K tokens)? It adds up to 1 call. [y/n] ");
      // No default, typed after it appears, as at Continue?.
      assert.deepEqual(asked[compareAt].options, { ignoreMs: 200, typed: true });
      assert.match(asked[compareAt + 1].question, /^Continue\? \[y\/n\]/);
      assert.match(stdout.text, requests);
      assert.match(stdout.text, /Aborted: nothing was sent\./);
    }
    // An empty answer asks again: there is no default.
    const asked = [];
    const ask = async (question) => {
      asked.push(question);
      return ["2", "y", "n", "n", "1", "", "", "n", "n"][asked.length - 1] ?? "";
    };
    assert.equal(await main(["--base-url", subq.baseUrl, "--format", "none"], { isTTY: true, ask, homeDir: home, stdout: sink(), stderr: sink(), env: KEY_ENV }), 0);
    assert.equal(asked.filter((question) => /Also compare/.test(question)).length, 2);
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("askCompare names the cuts the session's events are larger than, counts --runs, and is skipped with --yes", async () => {
  const { askCompare } = await import("../src/guided.mjs");
  const ask = (answer) => {
    const asked = [];
    return { asked, io: { stdout: sink(), prompter: { ask: async (question) => (asked.push(question), answer), say() {} } } };
  };
  const big = { tokens: 3_300_000, transcriptTokens: 3_200_000 };
  const both = ask("y");
  assert.equal(await askCompare({ run: big, options: { runs: 1, compareBudgets: [200_000, 1_000_000] }, io: both.io }), true);
  assert.equal(both.asked[0], "  Also compare with shorter reads (the first 1M and 200K tokens)? It adds up to 2 calls. [y/n] ");
  const runs = ask("n");
  assert.equal(await askCompare({ run: big, options: { runs: 3, compareBudgets: [1_000_000, 200_000] }, io: runs.io }), false);
  assert.match(runs.asked[0], /It adds up to 6 calls\./);
  // The events decide, as in runAudit: 250K with the prompt, 190K of events, no cut applies.
  const near = ask("y");
  assert.equal(await askCompare({ run: { tokens: 250_000, transcriptTokens: 190_000 }, options: { runs: 1, compareBudgets: [1_000_000, 200_000] }, io: near.io }), false);
  assert.equal(near.asked.length, 0);
  for (const options of [{ yes: true }, { dryRun: true }, { compare: true }]) {
    const skipped = ask("y");
    assert.equal(await askCompare({ run: big, options: { runs: 1, compareBudgets: [1_000_000, 200_000], ...options }, io: skipped.io }), false);
    assert.equal(skipped.asked.length, 0, JSON.stringify(options));
  }
  assert.equal(await askCompare({ run: big, options: { runs: 1 }, io: { stdout: sink(), prompter: null } }), false);
});

test("own session: no comparison question for a session no cut would shorten, with --compare, or with --dry-run", async () => {
  const subq = await fakeSubq();
  const small = homeWithSession("/Users/you/work/none", ["fix it", "ok"]);
  const large = homeWithSession("/Users/you/work/none", ["x".repeat(900_000), "ok"]);
  try {
    const run = async (home, args, answers) => {
      const asked = [];
      const ask = async (question) => {
        asked.push(question);
        return answers[asked.length - 1] ?? "";
      };
      const stdout = sink();
      const code = await main([...args, "--base-url", subq.baseUrl, "--format", "none"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: KEY_ENV });
      assert.equal(code, 0, stdout.text);
      assert.equal(asked.filter((question) => /Also compare/.test(question)).length, 0, asked.join(" | "));
      return stdout.text;
    };
    await run(small, [], ["2", "y", "n", "n", "1", "", "n"]);
    const compared = await run(large, ["--compare"], ["2", "y", "n", "n", "1", "", "n"]);
    assert.match(compared, /Requests: 2 \(the whole session, then cut to 200K; no cut to 1M, the whole session is smaller\)/);
    await run(large, ["--dry-run"], ["2", "y", "n", "n", "1", ""]);
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
    rmSync(small, { recursive: true, force: true });
    rmSync(large, { recursive: true, force: true });
  }
});

function homeWithSubagent(leadText, childText, { cwd = "/Users/you/work/none", leadTexts = [leadText, "ok"] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  const project = join(home, ".omp", "agent", "sessions", "-work-proj");
  mkdirSync(join(project, "lead1"), { recursive: true });
  writeFileSync(join(project, "2026-03-01T10-00-00-000Z_lead1.jsonl"), ompSession(cwd, leadTexts));
  writeFileSync(join(project, "lead1", "child.jsonl"), ompSession(cwd, [childText, "done"]));
  return home;
}

test("own session over the limit: it offers the lead session alone with its size, and lead only goes on to the preview", { timeout: 20_000 }, async () => {
  const subq = await fakeSubq();
  // A 200,000-token limit: about 188K tokens of subagent text puts the whole run over it.
  const home = homeWithSubagent("fix it", "y".repeat(600_000));
  const args = ["--max-context", "200000", "--base-url", subq.baseUrl, "--format", "none"];
  try {
    const asked = [];
    const ask = async (question, options) => {
      asked.push({ question, options });
      return ["2", "y", "n", "n", "1", "", "y", "n"][asked.length - 1] ?? "";
    };
    const stdout = sink();
    const code = await main(args, { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: KEY_ENV });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /The session with its subagent file is over the context limit\.\n  The lead session alone is \d+ tokens \(one request, estimated before rules and the diff\): fits\.\n/);
    const offer = asked.find((item) => /Audit the lead session only\?/.test(item.question));
    assert.equal(offer.question, "  Audit the lead session only? n quits. [y/n] ");
    assert.deepEqual(offer.options, { ignoreMs: 200, typed: true });
    // Lead only: one file, then the usual typed "Continue?".
    assert.match(stdout.text, /Files: +1 transcript file\n/);
    assert.match(asked.at(-1).question, /^Continue\? \[y\/n\]/);
    assert.match(stdout.text, /Aborted: nothing was sent\./);

    // n quits as before: the packer's message with both flags, exit 2, nothing sent.
    const quit = [];
    const stderr = sink();
    const quitCode = await main(args, {
      isTTY: true,
      ask: async (question) => (quit.push(question), ["2", "y", "n", "n", "1", "", "n"][quit.length - 1] ?? ""),
      homeDir: home, stdout: sink(), stderr, env: KEY_ENV,
    });
    assert.equal(quitCode, 2);
    assert.match(stderr.text, /with 65,536 reserved for the response is over the 200,000 token context limit\. Narrow the session and retry:\n  --window <base>\.\.<head>.*\n  --lead-only/);
    assert.ok(!quit.some((question) => /Continue\?/.test(question)));
    assert.equal(subq.requests.length, 0);
  } finally {
    subq.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session over the limit: no offer when the lead alone is still over it", { timeout: 20_000 }, async () => {
  const home = homeWithSubagent("x".repeat(600_000), "y".repeat(600_000));
  try {
    const asked = [];
    const stdout = sink();
    const stderr = sink();
    const code = await main(["--max-context", "200000"], {
      isTTY: true,
      ask: async (question) => (asked.push(question), ["2", "y", "n", "n", "1", ""][asked.length - 1] ?? ""),
      homeDir: home, stdout, stderr, env: KEY_ENV,
    });
    assert.equal(code, 2);
    assert.match(stdout.text, /The lead session alone is [\d.]+K tokens, still over the limit\./);
    assert.ok(!asked.some((question) => /Audit the lead session only/.test(question)));
    assert.match(stderr.text, /--lead-only/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session over the limit by the listing: n at the lead-only offer quits at once, even when redaction would make it fit", { timeout: 20_000 }, async () => {
  // The subagent is long API keys: about 188K tokens as listed, a few K once redacted.
  const keys = Array.from({ length: 1_150 }, (_, index) => `sk-${String(index).padStart(4, "0")}${"a".repeat(500)}`).join(" ");
  const home = homeWithSubagent("fix it", keys);
  try {
    const asked = [];
    const stderr = sink();
    const code = await main(["--max-context", "200000", "--format", "none"], {
      isTTY: true,
      ask: async (question) => (asked.push(question), ["2", "y", "n", "n", "1", "", "n"][asked.length - 1] ?? ""),
      homeDir: home, stdout: sink(), stderr, env: KEY_ENV,
    });
    assert.equal(code, 2);
    assert.ok(asked.some((question) => /Audit the lead session only/.test(question)));
    assert.ok(!asked.some((question) => /Continue\?|Also compare/.test(question)), asked.join(" | "));
    assert.match(stderr.text, /--window <base>\.\.<head>.*\n  --lead-only/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session over the limit only once the rules are added: the compare answer carries into the lead-only retry", { timeout: 20_000 }, async () => {
  // About 44K tokens of rules, a 70K-token lead and a 60K-token subagent:
  // listed, the session fits a 200,000 limit; packed with the rules it does not.
  const { repo, head } = gitRepo({ agents: `${"Rule. ".repeat(23_500)}\n` });
  const home = homeWithSubagent(null, "c".repeat(192_000), { cwd: repo, leadTexts: ["l".repeat(224_000), `Committed: [main ${head.slice(0, 7)}] done`] });
  try {
    const asked = [];
    const stdout = sink();
    const code = await main(["--max-context", "200000", "--compare-budgets", "50000", "--format", "none"], {
      isTTY: true,
      ask: async (question) => (asked.push(question), ["2", "y", "n", "n", "1", "", "y", "y", "n"][asked.length - 1] ?? ""),
      homeDir: home, cwd: repo, stdout, stderr: sink(), env: KEY_ENV,
    });
    assert.equal(code, 0, stdout.text);
    assert.equal(asked.filter((question) => /Also compare/.test(question)).length, 1, asked.join(" | "));
    assert.ok(asked.findIndex((question) => /Also compare/.test(question)) < asked.findIndex((question) => /Audit the lead session only/.test(question)));
    assert.match(asked.at(-1), /^Continue\?/);
    assert.match(stdout.text, /Requests: 2 \(the whole session, then cut to 50K\)/);
    assert.match(stdout.text, /Files: +1 transcript file\n/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("with --lead-only the compare question goes by the lead's size, not the whole run's", { timeout: 20_000 }, async () => {
  const home = homeWithSubagent("fix it", "y".repeat(900_000));
  try {
    const asked = [];
    const stdout = sink();
    const code = await main(["--lead-only", "--format", "none"], {
      isTTY: true,
      ask: async (question) => (asked.push(question), ["2", "y", "n", "n", "1", "", "n"][asked.length - 1] ?? ""),
      homeDir: home, stdout, stderr: sink(), env: KEY_ENV,
    });
    assert.equal(code, 0, stdout.text);
    assert.ok(!asked.some((question) => /Also compare/.test(question)), asked.join(" | "));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("leadOnlyRun sizes the lead file alone, bytes included, so a rough size never counts the subagents", async () => {
  const { leadOnlyRun } = await import("../src/search.mjs");
  const home = homeWithSubagent("fix it", "y".repeat(600_000));
  try {
    const project = join(home, ".omp", "agent", "sessions", "-work-proj");
    const lead = join(project, "2026-03-01T10-00-00-000Z_lead1.jsonl");
    const run = { lead, children: [{ path: join(project, "lead1", "child.jsonl") }], bytes: 400 * 1024 * 1024, fileTokens: 130_000_000, tokens: 130_000_000, estimated: "rough", fit: "may not fit" };
    const alone = leadOnlyRun(run, { maxContext: 200_000 });
    assert.equal(alone.children.length, 0);
    assert.ok(alone.bytes < 2_000, String(alone.bytes));
    assert.equal(alone.estimated, "parsed");
    assert.equal(alone.fit, "fits");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: the repository, base and head are worked out from the session and confirmed", async () => {
  const { repo, base, head } = gitRepo();
  const home = homeWithSession(repo, ["fix it", `Committed: [main ${head.slice(0, 7)}] feat: the session's work`, "thanks"]);
  try {
    const { ask, asked } = scripted("2", "y", "n", "n", "1", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(asked[5], /Use these\? \[Y\/n\]/);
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
    const { ask, asked } = scripted("2", "y", "n", "n", "1", "n", "", base.slice(0, 7), "nope", "HEAD");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(asked[6], /Repository path, or none \[/);
    assert.match(asked[7], /Base commit/);
    assert.match(asked[8], /Head commit/);
    assert.match(stdout.text, /Not a commit in .*: nope/);
    assert.match(asked[9], /Head commit/);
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
    const { ask, asked } = scripted("y", "n", "m");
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
    assert.deepEqual(asked.map((question) => question.split(/[?[]/)[0].trim()), ["Continue", "Open the report in your browser", "Save the report as"]);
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
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--quiet", "--format", "none"], {
      stdout,
      stderr: sink(),
      env: KEY_ENV,
    });
    assert.equal(code, 0);
    assert.match(
      stdout.text,
      /^no verified findings; One request, estimated: [\d,]+ tokens; All calls, measured: 6,100 tokens; \$0\.00; [\d.]+ s; 0 unverified\n/,
    );
    assert.doesNotMatch(stdout.text, /Reading the whole session/);
  } finally {
    subq.close();
  }
});

test("cancelling at a demo prompt exits 130 and removes the demo directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  try {
    // Demo, quick, then end of input at "Continue?".
    const answers = ["1", "1", null];
    const stderr = sink();
    const code = await main([], { ask: async () => answers.shift(), stdout: sink(), stderr, env: KEY_ENV, tmpDir: root });
    assert.equal(code, 130);
    assert.equal(stderr.text, "\nCancelled.\n");
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Ctrl-C during a demo call removes the demo directory and exits 130", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const { EventEmitter } = await import("node:events");
  const fakeProcess = new EventEmitter();
  const exits = [];
  fakeProcess.exit = (code) => exits.push(code);
  try {
    const stderr = sink();
    const ask = async (question) => {
      // The person presses Ctrl-C while the run is in progress.
      if (/Continue/.test(question)) fakeProcess.emit("SIGINT");
      return "n";
    };
    await main(["--demo", "quick"], { ask, stdout: sink(), stderr, env: KEY_ENV, tmpDir: root, process: fakeProcess });
    assert.deepEqual(exits, [130]);
    assert.match(stderr.text, /Cancelled\./);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(fakeProcess.listenerCount("SIGINT"), 0, "the handler is removed after the run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [signal, code] of [["SIGHUP", 129], ["SIGTERM", 143]]) {
  test(`${signal} during a demo removes the demo directory and exits ${code}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "guided-root-"));
    const { EventEmitter } = await import("node:events");
    const fakeProcess = new EventEmitter();
    const exits = [];
    fakeProcess.exit = (value) => exits.push(value);
    try {
      const stderr = sink();
      let seen;
      const ask = async (question) => {
        if (/Continue/.test(question)) {
          seen = readdirSync(root).length;
          fakeProcess.emit(signal);
        }
        return "n";
      };
      await main(["--demo", "quick"], { ask, stdout: sink(), stderr, env: KEY_ENV, tmpDir: root, process: fakeProcess });
      assert.equal(seen, 1, "the demo directory existed when the signal came");
      assert.deepEqual(exits, [code]);
      assert.match(stderr.text, /Cancelled\./);
      assert.deepEqual(readdirSync(root), []);
      for (const event of ["SIGINT", "SIGHUP", "SIGTERM", "exit"]) {
        assert.equal(fakeProcess.listenerCount(event), 0, `the ${event} handler is removed after the run`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("an exit from elsewhere during a demo still removes the demo directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const { EventEmitter } = await import("node:events");
  const fakeProcess = new EventEmitter();
  fakeProcess.exit = () => {};
  try {
    let after;
    const ask = async (question) => {
      if (/Continue/.test(question)) {
        // As if process.exit() ran somewhere else: Node emits "exit".
        fakeProcess.emit("exit", 1);
        after = readdirSync(root).length;
      }
      return "n";
    };
    await main(["--demo", "quick"], { ask, stdout: sink(), stderr: sink(), env: KEY_ENV, tmpDir: root, process: fakeProcess });
    assert.equal(after, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the guided start checks the key before the first menu and says how to set it (except with --dry-run)", async () => {
  const { ask, asked } = scripted("2");
  const stdout = sink();
  const stderr = sink();
  const code = await main([], { ask, stdout, stderr, env: {} });
  assert.equal(code, 2);
  assert.equal(asked.length, 0, "no question is asked without a key");
  assert.doesNotMatch(stdout.text, /What would you like to audit/);
  assert.match(stderr.text, /SUBQ_API_KEY is not set\. Set it in this shell, then run again:\n  export SUBQ_API_KEY=<your key>\n/);
  // Session files without a key get the same message, from runAudit.
  const files = sink();
  assert.equal(await main([FIXTURE, "--yes"], { stdout: sink(), stderr: files, env: {} }), 2);
  assert.match(files.text, /SUBQ_API_KEY is not set\. Set it in this shell, then run again:\n  export SUBQ_API_KEY=<your key>\n/);
  // An empty key is no key.
  const empty = scripted("2");
  assert.equal(await main([], { ask: empty.ask, stdout: sink(), stderr: sink(), env: { SUBQ_API_KEY: "" } }), 2);
  assert.equal(empty.asked.length, 0);
  // --dry-run sends nothing, so it needs no key and the menu is shown.
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  try {
    const dry = scripted("2", "n", "n", "n");
    const dryOut = sink();
    assert.equal(await main(["--dry-run"], { ask: dry.ask, homeDir: home, stdout: dryOut, stderr: sink(), env: {} }), 2);
    assert.match(dryOut.text, /What would you like to audit/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: choosing none ends with a message and exit 0", async () => {
  const home = listingHome();
  try {
    const { ask } = scripted("2", "y", "n", "n", "q");
    const stdout = sink();
    const stderr = sink();
    const code = await main(["--dry-run"], { ask, homeDir: home, stdout, stderr, env: {} });
    assert.equal(code, 0);
    assert.match(stdout.text, /Nothing audited\. Run agent-session-audit again to choose another session or the demo\./);
    assert.equal(stderr.text, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: no sessions found ends with a guided message, not the usage error", async () => {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  try {
    const { ask } = scripted("2", "y", "y", "y");
    const stdout = sink();
    const stderr = sink();
    const code = await main(["--dry-run"], { ask, homeDir: home, stdout, stderr, env: {} });
    assert.equal(code, 2);
    assert.match(stdout.text, /No sessions found in the folders searched/);
    assert.match(stdout.text, /agent-session-audit <session\.jsonl>/);
    assert.equal(stderr.text, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: past the first 20 with m, and an invalid answer is asked again", async () => {
  const home = mkdtempSync(join(tmpdir(), "guided-home-"));
  try {
    const project = join(home, ".omp", "agent", "sessions", "-Users-you-work");
    mkdirSync(project, { recursive: true });
    for (let index = 1; index <= 22; index += 1) {
      const name = `s${String(index).padStart(2, "0")}`;
      writeFileSync(join(project, `2026-01-01T00-00-00-000Z_${name}.jsonl`), ompSession(`/Users/you/work/${name}`, ["z".repeat(200 * index)]));
    }
    // Own sessions, OMP only, an invalid answer, more, then #22 (the smallest);
    // its cwd is not a repository here, so no repository.
    const { ask, asked } = scripted("2", "y", "n", "n", "abc", "m", "22", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.equal(asked[4], "22 sessions found, showing the 20 largest. Type a number (1-20) to audit that session, m to show the next 2, or q to quit: ");
    assert.match(stdout.text, /Please answer a number from 1 to 20, or m or q\./);
    assert.match(stdout.text, /… 2 smaller session\(s\) not shown yet/);
    assert.match(stdout.text, /^ +22\. .* s01 /m);
    assert.equal(asked[6], "22 sessions found, showing all 22. Type a number (1-22) to audit that session, or q to quit: ");
    assert.match(stdout.text, /Auditing: 2026-\d\d-\d\d  OMP  s01\n/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: the current directory is used when the session's cwd is not here but the name matches", async () => {
  const { repo, base, head } = gitRepo();
  const { basename } = await import("node:path");
  const home = homeWithSession(`/Users/you/elsewhere/${basename(repo)}`, ["fix it", `[main ${head.slice(0, 7)}] done`]);
  try {
    const { ask } = scripted("2", "y", "n", "n", "1", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { ask, homeDir: home, cwd: repo, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /Repository  .*\(the current directory\)/);
    assert.match(stdout.text, new RegExp(`Base        ${base.slice(0, 7)}`));
    assert.match(stdout.text, new RegExp(`Head        ${head.slice(0, 7)}`));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: a session that made the repository's first commit says there is no base", async () => {
  const repo = mkdtempSync(join(tmpdir(), "guided-root-commit-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_AUTHOR_DATE: "2026-03-01T10:01:30Z", GIT_COMMITTER_DATE: "2026-03-01T10:01:30Z" };
  execFileSync("git", ["-C", repo, "init", "-q", "--initial-branch=main"], { env });
  writeFileSync(join(repo, "AGENTS.md"), "Run the tests.\n");
  execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "add", "."], { env });
  execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "commit", "-qm", "feat: first"], { env });
  const home = homeWithSession(repo, ["start a project", "made the first commit"]);
  try {
    const { ask } = scripted("2", "y", "n", "n", "1", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /Base        none  \(none: the head is the repository's first commit\)/);
    assert.match(stdout.text, /Note: The head is the repository's first commit, so there is no base commit: the diff will be the working tree against HEAD/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search without a terminal lists the sessions with their paths, picks none and parses no transcript", async () => {
  const home = listingHome();
  try {
    const stdout = sink();
    const found = await searchSessions({ search: "omp", homeDir: home, maxContext: 4_000_000, stdout });
    // Nothing is picked: the newest session may be the caller's own live one.
    assert.equal(found.reason, "listed");
    assert.deepEqual(found.selected, []);
    assert.deepEqual(found.inputs, []);
    assert.doesNotMatch(stdout.text, /Auditing the newest session/);
    // Newest first, each with its lead file's path, home shown as ~.
    assert.match(stdout.text, /Sessions found, newest first:\n  2026-01-04  OMP  small  ~\/\.omp\/agent\/sessions\/\S+\.jsonl\n/);
    assert.ok(!stdout.text.includes(home), "the home directory is shown as ~");
    assert.match(stdout.text, /Nothing audited: without a terminal a session is never picked for you/);
    assert.match(stdout.text, /--dry-run\n.*--yes/s);
    // Regression: the 20 largest sessions were parsed only to print a table nobody chose from.
    assert.doesNotMatch(stdout.text, /est\. tokens/);
    for (const run of found.entries[0].runs) assert.equal(run.estimated, null, run.repository);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search on a terminal: choosing none ends with a message and exit 0, as in the guided path", async () => {
  const home = listingHome();
  try {
    const { ask } = scripted("q");
    const stdout = sink();
    const stderr = sink();
    const code = await main(["--search", "omp", "--dry-run"], { ask, homeDir: home, stdout, stderr, env: {} });
    assert.equal(code, 0);
    assert.match(stdout.text, /Nothing audited\. Run agent-session-audit again/);
    assert.equal(stderr.text, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: Continue? has no default, so only a typed y sends", async () => {
  const subq = await fakeSubq();
  try {
    // Enter alone, twice, then n: nothing is sent.
    const refused = scripted("", "", "n");
    const stdout = sink();
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--format", "md"], {
      isTTY: true, ask: refused.ask, stdout, stderr: sink(), env: KEY_ENV,
    });
    assert.equal(code, 0);
    assert.match(stdout.text, /Aborted: nothing was sent\./);
    assert.equal(subq.requests.length, 0);
    assert.deepEqual(refused.asked, ["Continue? [y/n] ", "Continue? [y/n] ", "Continue? [y/n] "]);
    assert.match(stdout.text, /Please type y or n, then Enter\./);

    // Only Enter: asked again until it gives up, still nothing sent.
    const silent = scripted();
    const code2 = await main([FIXTURE, "--base-url", subq.baseUrl, "--format", "md"], {
      isTTY: true, ask: silent.ask, stdout: sink(), stderr: sink(), env: KEY_ENV,
    });
    assert.notEqual(code2, 0);
    assert.equal(subq.requests.length, 0);

    // A typed y sends.
    const accepted = scripted("", "y");
    const cwd = mkdtempSync(join(tmpdir(), "guided-cwd-"));
    const previous = process.cwd();
    try {
      process.chdir(cwd);
      const code3 = await main([FIXTURE, "--base-url", subq.baseUrl, "--format", "md", "--out", join(cwd, "out")], {
        isTTY: true, ask: accepted.ask, stdout: sink(), stderr: sink(), env: KEY_ENV,
      });
      assert.equal(code3, 0);
      assert.equal(subq.requests.length, 1);
    } finally {
      process.chdir(previous);
      rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    subq.close();
  }
});

test("own session: Audit which session? has no default, an empty answer asks again", async () => {
  const home = homeWithSession("/Users/you/work/none", ["fix it"]);
  try {
    const { ask, asked } = scripted("2", "y", "n", "n", "", "", "q");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    const which = asked.filter((question) => question.startsWith("1 session found"));
    assert.equal(which.length, 3);
    assert.doesNotMatch(which[0], /\[1\]/);
    assert.equal(which[0], "1 session found. Type 1 to audit it, or q to quit: ");
    assert.match(stdout.text, /Please answer 1, or q\./);
    assert.match(stdout.text, /Nothing audited/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: commit subjects and paths shown before the audit are redacted and kept on one line", async () => {
  const key = "sk-abcdefghijklmnopqrstuvwxyz0123";
  const { repo, head } = gitRepo({ headSubject: `feat: use ${key} for now` });
  const home = homeWithSession(repo, ["fix it", `Committed: [main ${head.slice(0, 7)}] done`]);
  try {
    const { ask } = scripted("2", "y", "n", "n", "1", "");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, new RegExp(`Head        ${head.slice(0, 7)}  feat: use \\[REDACTED:api_key\\] for now`));
    assert.doesNotMatch(stdout.text, new RegExp(key));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("--search on a terminal works out and confirms the repository, base and head, as the guided path does", async () => {
  const { repo, base, head } = gitRepo();
  const home = homeWithSession(repo, ["fix it", `Committed: [main ${head.slice(0, 7)}] feat: the session's work`]);
  try {
    // The session number, then "Use these?" (default yes).
    const { ask, asked } = scripted("1", "");
    const stdout = sink();
    const code = await main(["--search", "omp", "--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.equal(asked[0], "1 session found. Type 1 to audit it, or q to quit: ");
    assert.match(asked[1], /Use these\? \[Y\/n\]/);
    assert.match(stdout.text, new RegExp(`Base        ${base.slice(0, 7)}`));
    assert.match(stdout.text, new RegExp(`Head        ${head.slice(0, 7)}`));
    // Regression: the audit ran with no repository, so no rules and no diff.
    assert.match(stdout.text, /Rules: \d+ bytes from 1 file/);
    assert.match(stdout.text, /Diff: \d+ bytes over 1 file/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("own session: a working directory with no commits yet is reported and the revisions are asked for", async () => {
  const repo = mkdtempSync(join(tmpdir(), "guided-unborn-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const home = homeWithSession(repo, ["start a project"]);
  try {
    // The session number, then "none" at the repository question.
    const { ask, asked } = scripted("2", "y", "n", "n", "1", "none");
    const stdout = sink();
    const code = await main(["--dry-run"], { isTTY: true, ask, homeDir: home, stdout, stderr: sink(), env: {} });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /Repository  none found  \(.*guided-unborn-.* has no commits yet\)/);
    assert.match(asked[5], /Repository path, or none \[none\]/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("the request preview pluralises properly and says how many calls in plain words", async () => {
  const { ask } = scripted("n");
  const stdout = sink();
  const code = await main([FIXTURE], { isTTY: true, ask, stdout, stderr: sink(), env: KEY_ENV });
  assert.equal(code, 0, stdout.text);
  const preview = stdout.text.slice(stdout.text.indexOf("About to send"));
  assert.match(preview, /\n  Files:  1 transcript file\n/);
  assert.match(preview, /\n  Requests: 1 \(the whole session\), plus up to 1 repair call\n/);
  assert.match(preview, /\n  Tokens: about [\d.]+K? across all calls, estimated; about [\d.]+K? if every call needs a repair call \(input only\)\n +[\d,]+ \(One request, estimated\); limit 4,000,000 per request - fits\n/);
  assert.match(preview, /\n  Rules:  0 bytes from 0 files\n  Diff:   0 bytes over 0 files\n/);
  assert.doesNotMatch(preview, /\(s\)|arm/);
});

test("after a run the session, pack and rules lines follow the summary, dimmed on a terminal and plain with NO_COLOR", async () => {
  const subq = await fakeSubq();
  try {
    for (const env of [{}, { NO_COLOR: "1" }]) {
      const { ask } = scripted("y");
      const stdout = sink({ tty: true });
      const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--format", "none"], { isTTY: true, ask, stdout, stderr: sink(), env: { ...KEY_ENV, ...env } });
      assert.equal(code, 0, stdout.text);
      const cost = stdout.text.indexOf("Cost");
      const session = stdout.text.indexOf("Session: 1 file, ");
      assert.ok(cost > 0 && session > cost, "the stats block comes after the summary");
      assert.ok(stdout.text.indexOf("Result") < cost);
      const tail = stdout.text.slice(session - 4, stdout.text.indexOf("Report not saved"));
      const lines = tail.split("\n").filter(Boolean);
      assert.ok(lines.some((line) => line.includes("Pack: ")) && lines.some((line) => line.includes("Redactions: ")));
      // The session facts are short lines, not one long line.
      assert.ok(lines.some((line) => /^(\x1b\[2m)?  [\d,]+ bytes read(\x1b\[22m)?$/.test(line)), tail);
      assert.ok(lines.some((line) => /^(\x1b\[2m)?  [\d,]+ bytes kept and sent(\x1b\[22m)?$/.test(line)), tail);
      assert.ok(lines.every((line) => line.replace(/\x1b\[\d+m/g, "").length <= 80), tail);
      if (env.NO_COLOR) {
        assert.doesNotMatch(stdout.text.slice(cost), /\x1b\[/);
      } else {
        for (const line of lines) assert.match(line, /^\x1b\[2m.*\x1b\[22m$/, JSON.stringify(line));
      }
    }
  } finally {
    subq.close();
  }
});

test("with --html on a terminal it still asks whether to open the report in your browser; --open does not ask", async () => {
  const subq = await fakeSubq();
  const dir = mkdtempSync(join(tmpdir(), "guided-html-"));
  try {
    for (const [answer, opens] of [["y", 1], ["n", 0]]) {
      const htmlPath = join(dir, `report-${answer}.html`);
      const spawned = [];
      const { ask, asked } = scripted("y", answer, "n");
      const stdout = sink();
      const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--html", htmlPath], {
        isTTY: true, ask, stdout, stderr: sink(), env: KEY_ENV, spawnImpl: (...args) => (spawned.push(args), { on() {}, unref() {} }),
      });
      assert.equal(code, 0, stdout.text);
      assert.deepEqual(asked.map((question) => question.split(/[?[]/)[0].trim()), ["Continue", "Open the report in your browser", "Save the report as"]);
      assert.ok(existsSync(htmlPath), "--html writes the file whatever the answer");
      assert.equal(spawned.length, opens);
      assert.match(stdout.text, new RegExp(`HTML report: ${htmlPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    const spawned = [];
    const { ask, asked } = scripted("y", "n");
    const code = await main([FIXTURE, "--base-url", subq.baseUrl, "--html", join(dir, "open.html"), "--open"], {
      isTTY: true, ask, stdout: sink(), stderr: sink(), env: KEY_ENV, spawnImpl: (...args) => (spawned.push(args), { on() {}, unref() {} }),
    });
    assert.equal(code, 0);
    assert.deepEqual(asked.map((question) => question.split(/[?[]/)[0].trim()), ["Continue", "Save the report as"]);
    assert.equal(spawned.length, 1);
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
