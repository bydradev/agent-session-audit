import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateFixture } from "../fixtures/recall/generate.mjs";
import { loadEvents } from "../src/audit.mjs";
import { describeRevision, gitToplevel, inferRevisions, resolveCommits, sessionClues } from "../src/repo.mjs";

const T0 = Date.parse("2026-03-01T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "infer-repo-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (args, at) =>
    execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      env: at ? { ...env, GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) } : env,
    }).trim();
  git(["init", "-q", "--initial-branch=main"]);
  const commit = (file, message, at) => {
    writeFileSync(join(repo, file), message);
    git(["add", file]);
    git(["commit", "-qm", message], at);
    return git(["rev-parse", "HEAD"]);
  };
  return { repo, git, commit };
}

function events(texts, start = T0, step = 60_000) {
  return texts.map((text, index) => ({
    id: `E${String(index + 1).padStart(6, "0")}`,
    role: "assistant",
    text,
    timestamp: iso(start + index * step),
  }));
}

test("session clues: hashes with letters and digits, created branches and the time span", () => {
  const clues = sessionClues([
    { text: "[main 1a2b3c4] fix: it", timestamp: "2026-03-01T10:00:00Z" },
    { command: "git checkout -b feat/guided", text: "Switched to a new branch 'feat/guided'" },
    { text: "1234567 bytes, deadbee, cafe12345678 and git switch -c docs/x.", timestamp: "2026-03-01T11:00:00Z" },
  ]);
  assert.deepEqual(clues.hashes.sort(), ["1a2b3c4", "cafe12345678"]);
  assert.deepEqual(clues.branches.sort(), ["docs/x", "feat/guided"]);
  assert.equal(clues.start, Date.parse("2026-03-01T10:00:00Z"));
  assert.equal(clues.end, Date.parse("2026-03-01T11:00:00Z"));
});

test("head is the session commit the transcript names; base the last commit before the session", async () => {
  const { repo, git, commit } = makeRepo();
  try {
    const before = commit("a.txt", "chore: before", T0 - 3_600_000);
    const named = commit("b.txt", "feat: named in the transcript", T0 + 10 * 60_000);
    // A later local commit in the session span that the transcript never names.
    git(["checkout", "-qb", "other"]);
    commit("c.txt", "chore: unrelated", T0 + 20 * 60_000);
    git(["checkout", "-q", "main"]);
    const transcript = events(["starting", `[main ${named.slice(0, 7)}] feat: named in the transcript`, "done"], T0, 15 * 60_000);
    const result = await inferRevisions({ repoPath: repo, events: transcript });
    assert.equal(result.repo, await gitToplevel(repo));
    assert.equal(result.head.sha, named);
    assert.equal(result.base.sha, before);
    assert.match(result.headReason, /transcript names/);
    assert.match(result.baseReason, /before the session started/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("without a named commit the newest local commit in the session span is the head", async () => {
  const { repo, commit } = makeRepo();
  try {
    const before = commit("a.txt", "chore: before", T0 - 60_000);
    commit("b.txt", "feat: one", T0 + 5 * 60_000);
    const last = commit("c.txt", "feat: two", T0 + 40 * 60_000);
    // After the session's last event plus an hour: not part of it.
    commit("d.txt", "feat: much later", T0 + 5 * 3_600_000);
    const result = await inferRevisions({ repoPath: repo, events: events(["a", "b"], T0, 30 * 60_000) });
    assert.equal(result.head.sha, last);
    assert.equal(result.base.sha, before);
    assert.match(result.headReason, /newest local commit/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("no commit during the session means the working tree against HEAD", async () => {
  const { repo, commit } = makeRepo();
  try {
    commit("a.txt", "chore: before", T0 - 3_600_000);
    const result = await inferRevisions({ repoPath: repo, events: events(["a", "b"]) });
    assert.equal(result.head, null);
    assert.equal(result.base, null);
    assert.match(result.note, /working tree against HEAD/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a directory that is not a repository yields no repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infer-none-"));
  try {
    assert.equal(await gitToplevel(dir), null);
    assert.equal(await gitToplevel(join(dir, "missing")), null);
    const result = await inferRevisions({ repoPath: dir, events: events(["a"]) });
    assert.equal(result.repo, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("names that are not commits, or look like options, are ignored", async () => {
  const { repo, commit } = makeRepo();
  try {
    const sha = commit("a.txt", "chore: one", T0);
    const found = await resolveCommits(repo, [sha.slice(0, 7), "abc1234", "--all", "no such branch", "main"]);
    assert.deepEqual([...found.keys()].sort(), [sha.slice(0, 7), "main"].sort());
    assert.equal(found.get("main").subject, "chore: one");
    assert.equal(await describeRevision(repo, "--output=x"), null);
    assert.equal(await describeRevision(repo, "nope"), null);
    assert.equal((await describeRevision(repo, "HEAD")).sha, sha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the demo fixture's base and head are found from its session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infer-demo-"));
  try {
    const fixture = generateFixture({ out: dir, tokens: 20_000, seed: 7 });
    const { events: demoEvents } = await loadEvents([dir], { leadOnly: false });
    const result = await inferRevisions({ repoPath: join(dir, "repo"), events: demoEvents });
    assert.equal(result.head.sha, fixture.commits.head);
    assert.equal(result.base.sha, fixture.commits.base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a commit older than the session the base is head's parent, and the note says what is left out", async () => {
  const { repo, commit } = makeRepo();
  try {
    const first = commit("a.txt", "feat: early in the session", T0 + 5 * 60_000);
    const named = commit("b.txt", "feat: later", T0 + 10 * 60_000);
    const result = await inferRevisions({ repoPath: repo, events: events(["go", `[main ${named.slice(0, 7)}] feat: later`], T0, 15 * 60_000) });
    assert.equal(result.head.sha, named);
    assert.equal(result.base.sha, first);
    assert.match(result.note, /earlier commits made during the session are left out of the diff/);

    const untimed = await inferRevisions({ repoPath: repo, clues: { hashes: [named.slice(0, 7)], branches: [], start: null, end: null } });
    assert.equal(untimed.base.sha, first);
    assert.match(untimed.note, /no timestamps.*left out of the diff/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a session whose commit is the repository's first has no base, with a note", async () => {
  const { repo, commit } = makeRepo();
  try {
    const only = commit("a.txt", "feat: first", T0 + 60_000);
    const result = await inferRevisions({ repoPath: repo, events: events(["a", "b"]) });
    assert.equal(result.head.sha, only);
    assert.equal(result.base, null);
    assert.match(result.note, /no base commit: the diff will be the working tree against HEAD/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("two session commits in the same second: the child is head, not its parent", async () => {
  const { repo, commit } = makeRepo();
  try {
    const before = commit("a.txt", "chore: start", T0 - 3_600_000);
    const parent = commit("b.txt", "feat: first", T0 + 120_000);
    const child = commit("c.txt", "feat: second", T0 + 120_000);
    // The transcript names the parent before the child, and so does a log
    // sorted by time only.
    for (const texts of [[`[main ${parent.slice(0, 7)}] first`, `[main ${child.slice(0, 7)}] second`], ["no hashes"]]) {
      const result = await inferRevisions({ repoPath: repo, events: events([...texts, "done"]) });
      assert.equal(result.head.sha, child, texts.join(" "));
      assert.equal(result.base.sha, before);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a repository with no commits yet is no repository for inference, and its diff is against the empty tree", async () => {
  const repo = mkdtempSync(join(tmpdir(), "infer-unborn-"));
  try {
    execFileSync("git", ["-C", repo, "init", "-q"]);
    writeFileSync(join(repo, "new.txt"), "hello\n");
    const result = await inferRevisions({ repoPath: repo, events: events(["start", "done"]) });
    assert.equal(result.repo, null);
    assert.ok(result.unborn);
    const { collectDiff } = await import("../src/repo.mjs");
    const diff = await collectDiff({ repoPath: repo });
    assert.deepEqual(diff.files, ["new.txt"]);
    assert.match(diff.diff, /Untracked files:\n  new\.txt/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
