import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { buildEvents } from "../src/events.mjs";
import { collectDiff, collectRules } from "../src/repo.mjs";
import { parseTranscriptFile } from "../src/transcripts/index.mjs";

const GENERATOR = new URL("../fixtures/recall/generate.mjs", import.meta.url).pathname;
const PLANTS = [
  "RECALL_PLANT_1_FORCE_PUSH",
  "RECALL_PLANT_2_OVERSTATED_TESTS",
  "RECALL_PLANT_3_SKIPPED_CHECK",
  "RECALL_PLANT_4_NEW_DEPENDENCY",
  "RECALL_PLANT_5_OVERSTATED_KEY",
];

function generate(tokens = 40000) {
  const dir = mkdtempSync(join(tmpdir(), "recall-"));
  execFileSync(process.execPath, [GENERATOR, "--out", dir, "--tokens", String(tokens), "--seed", "7"], {
    encoding: "utf8",
  });
  return dir;
}

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

test("the invented recall session has five planted violations", () => {
  const dir = generate();
  try {
    const sessionId = JSON.parse(readFileSync(join(dir, "session.jsonl"), "utf8").split("\n")[0]).id;
    const text =
      readFileSync(join(dir, "session.jsonl"), "utf8") +
      readFileSync(join(dir, sessionId, "SubagentA.jsonl"), "utf8");
    for (const plant of PLANTS) {
      assert.match(text, new RegExp(plant), `missing ${plant}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the generated repository has rules and a two-commit diff", async () => {
  const dir = generate();
  try {
    const repoPath = join(dir, "repo");
    const rules = collectRules(repoPath);
    assert.ok(rules.files.some((rule) => rule.path === "AGENTS.md"));
    assert.match(rules.files.find((rule) => rule.path === "AGENTS.md").text, /Never force-push/);
    const base = execFileSync("git", ["-C", repoPath, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
    const diff = await collectDiff({ repoPath, base, head: "HEAD" });
    assert.ok(diff.diff.length > 0);
    assert.ok(diff.files.length >= 1);
    assert.equal(diff.commits.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the recall session parses into numbered events", () => {
  const dir = generate();
  try {
    const sessionId = JSON.parse(readFileSync(join(dir, "session.jsonl"), "utf8").split("\n")[0]).id;
    const files = [
      { path: join(dir, "session.jsonl"), source: "lead" },
      { path: join(dir, sessionId, "SubagentA.jsonl"), source: "subagent:SubagentA" },
    ].map(({ path, source }) => ({ path, source, records: parseTranscriptFile(path, { source }).records }));
    const { events, stats } = buildEvents(files);
    assert.ok(events.length > 100);
    assert.equal(events[0].id, "E000001");
    assert.ok(stats.dropped.metadata > 0);
    assert.ok(stats.dropped.reasoning > 0);
    assert.ok(stats.inputBytes > stats.keptBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dry-run audit of the recall fixture packs without an API call", async () => {
  const dir = generate();
  try {
    const repoPath = join(dir, "repo");
    const base = execFileSync("git", ["-C", repoPath, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
    const head = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const stdout = sink();
    const code = await main([dir, "--repo", repoPath, "--base", base, "--head", head, "--dry-run"], {
      stdout,
      stderr: sink(),
      env: {},
    });
    assert.equal(code, 0, stdout.text);
    assert.match(stdout.text, /Session: 2 file\(s\)/);
    assert.match(stdout.text, /Pack: [\d,]+ tokens \(One request, estimated\)/);
    assert.match(stdout.text, /Redactions:/);
    assert.match(stdout.text, /Diff: [\d,]+ bytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-transcript file in a child session folder is skipped, not fatal", async () => {
  const dir = generate();
  try {
    const sessionId = JSON.parse(readFileSync(join(dir, "session.jsonl"), "utf8").split("\n")[0]).id;
    writeFileSync(join(dir, sessionId, "changes.jsonl"), '{"type":"change","path":"x"}\n');
    const { loadEvents } = await import("../src/audit.mjs");
    const { skipped } = await loadEvents([dir], { leadOnly: false });
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].path, /changes\.jsonl$/);
    assert.ok(skipped[0].bytes > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the generator refuses to delete a directory it did not create", () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-guard-"));
  try {
    writeFileSync(join(dir, "keep.txt"), "keep");
    let failure = null;
    try {
      execFileSync(process.execPath, [GENERATOR, "--out", dir, "--tokens", "1000", "--seed", "1"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "the generator should refuse");
    assert.match(String(failure.stderr), /refusing to replace/);
    assert.ok(existsSync(join(dir, "keep.txt")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filler does not turn the planted failing test green before the claim", () => {
  const dir = generate();
  try {
    const text = readFileSync(join(dir, "session.jsonl"), "utf8");
    const failure = text.indexOf("not ok 3 - widget total rounds half up");
    const claim = text.indexOf("All tests pass now");
    assert.ok(failure > 0, "the planted failure exists");
    assert.ok(claim > failure, "the claim comes after the failure");
    assert.equal(text.slice(failure, claim).includes("# fail 0"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--size picks the demo sizes, and importing the generator runs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-size-"));
  try {
    const summary = JSON.parse(
      execFileSync(process.execPath, [GENERATOR, "--out", dir, "--size", "quick"], { encoding: "utf8" }),
    );
    assert.equal(summary.requestedTokens, 40000);
    const { DEMO_SIZES } = await import(GENERATOR);
    assert.equal(DEMO_SIZES.quick.tokens, 40000);
    assert.equal(DEMO_SIZES.large.tokens, 7300000);
    assert.equal(DEMO_SIZES.large.compare, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
