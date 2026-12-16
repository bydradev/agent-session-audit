import assert from "node:assert/strict";
import { test } from "node:test";
import { applyWindow, assertDiffComplete } from "../src/audit.mjs";
import { AuditError } from "../src/errors.mjs";

const events = [
  { id: "E000001", text: "one", timestamp: "2026-01-01T00:00:00Z" },
  { id: "E000002", text: "two", timestamp: "2026-01-02T00:00:00Z" },
];

test("--base/--head alone do not narrow the transcript", async () => {
  // A nonexistent repo would throw if applyWindow tried to read commit times.
  const result = await applyWindow(events, { repo: "/does/not/exist", base: "a", head: "b" });
  assert.equal(result.events, events);
  assert.equal(result.dropped, 0);
});

test("no --window means no window even with a repository", async () => {
  const result = await applyWindow(events, { repo: "/does/not/exist" });
  assert.equal(result.events, events);
});

test("a diff cut at the 8 MiB cap stops the run with exit code 2", () => {
  assert.throws(
    () => assertDiffComplete({ diff: "partial", truncated: true }),
    (error) => error instanceof AuditError && error.exitCode === 2 && /8 MiB/.test(error.message),
  );
});

test("a complete diff passes through", () => {
  const diff = { diff: "full", truncated: false };
  assert.equal(assertDiffComplete(diff), diff);
  assert.equal(assertDiffComplete({ diff: "no flag" }).diff, "no flag");
});
