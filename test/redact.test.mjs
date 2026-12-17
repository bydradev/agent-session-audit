import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORIES, redactEvents, redactText } from "../src/redact.mjs";

const homeDir = "/Users/you";

const apiKeySamples = {
  "OpenAI-style": `sk-${"a1B2c3D4e5F6g7H8i9J0"}`,
  "OpenCode-style": `oc_sk_${"a1B2c3D4e5"}`,
  GitHub: `ghp_${"A1".repeat(15)}`,
  AWS: "AKIAIOSFODNN7EXAMPLE",
  Slack: "xoxb-1234567890-abcdef",
  Google: `AIza${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5"}`,
};

test("CATEGORIES lists every redaction category", () => {
  assert.deepEqual(CATEGORIES, ["api_key", "bearer", "private_key", "jwt", "home_dir"]);
});

for (const [name, secret] of Object.entries(apiKeySamples)) {
  test(`redacts ${name} API keys`, () => {
    const result = redactText(`token ${secret} end`, {});
    assert.equal(result.counts.api_key, 1);
    assert.ok(result.text.includes("[REDACTED:api_key]"));
    assert.ok(!result.text.includes(secret));
  });
}

test("redacts bearer headers, keeping the Authorization prefix", () => {
  const result = redactText("Authorization: Bearer abc.def-1234567890\nand bearer xyz7890123456789", {});
  assert.equal(result.counts.bearer, 2);
  assert.equal(result.text, "Authorization: Bearer [REDACTED:bearer]\nand [REDACTED:bearer]");
});
test("does not treat a short prose word after bearer as a token", () => {
  const result = redactText("bearer 1 of the report", {});
  assert.equal(result.counts.bearer, undefined);
  assert.equal(result.text, "bearer 1 of the report");
});

test("redacts JWTs", () => {
  const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl";
  const result = redactText(`token ${jwt}`, {});
  assert.equal(result.counts.jwt, 1);
  assert.ok(!result.text.includes(jwt));
  assert.ok(result.text.includes("[REDACTED:jwt]"));
});

test("redacts PEM private key blocks", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const result = redactText(`before\n${pem}\nafter`, {});
  assert.equal(result.counts.private_key, 1);
  assert.equal(result.text, "before\n[REDACTED:private_key]\nafter");
});

test("replaces the home directory everywhere", () => {
  const text = `cd ${homeDir}/project && cat ${homeDir}/.zshrc; ls ${homeDir}`;
  const result = redactText(text, { homeDir });
  assert.equal(result.counts.home_dir, 3);
  assert.equal(result.text, "cd $HOME/project && cat $HOME/.zshrc; ls $HOME");
  assert.ok(!result.text.includes(homeDir));
});

test("accepts a home directory with a trailing slash", () => {
  const result = redactText(`${homeDir}/project`, { homeDir: `${homeDir}/` });
  assert.equal(result.text, "$HOME/project");
  assert.equal(result.counts.home_dir, 1);
});

test("does not treat a longer user name as the home directory", () => {
  const result = redactText(`${homeDir}2/project`, { homeDir });
  assert.equal(result.text, `${homeDir}2/project`);
  assert.deepEqual(result.counts, {});
});

test("redacts the home directory before key patterns", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const result = redactText(`${homeDir}/.config/${secret}`, { homeDir });
  assert.deepEqual(result.counts, { home_dir: 1, api_key: 1 });
  assert.equal(result.text, "$HOME/.config/[REDACTED:api_key]");
});

test("counts repeated secrets and omits zero categories", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const result = redactText(`${secret} and ${secret}`, {});
  assert.deepEqual(result.counts, { api_key: 2 });
});

test("redactEvents aggregates counts without mutating the input", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const events = [
    { id: "E000001", role: "user", kind: "text", text: `${secret} in ${homeDir}/a`, source: "lead", file: "s.jsonl", recordIndex: 0 },
    { id: "E000002", role: "tool", kind: "tool_result", tool: "bash", text: `Bearer abc123456789012345 at ${homeDir}/b`, source: "subagent:one", file: "c.jsonl", recordIndex: 0 },
    { id: "E000003", role: "assistant", kind: "text", text: "nothing to hide", source: "lead", file: "s.jsonl", recordIndex: 1 },
  ];
  const snapshot = structuredClone(events);

  const result = redactEvents(events, { homeDir });

  assert.deepEqual(events, snapshot);
  assert.notEqual(result.events, events);
  assert.notEqual(result.events[0], events[0]);
  assert.deepEqual(result.counts, { api_key: 1, home_dir: 2, bearer: 1 });
  assert.equal(result.total, 4);
  assert.equal(result.events[0].text, "[REDACTED:api_key] in $HOME/a");
  assert.equal(result.events[1].text, "[REDACTED:bearer] at $HOME/b");
  assert.equal(result.events[2].text, "nothing to hide");
  assert.equal(result.events[2].id, "E000003");
});

test("redactEvents returns empty counts for no events", () => {
  const result = redactEvents([], { homeDir });
  assert.deepEqual(result, { events: [], counts: {}, total: 0 });
});

test("redacts the event label fields too", () => {
  const { events, counts, total } = redactEvents(
    [
      {
        id: "E000001",
        text: "ok",
        tool: "sk-abcdefghijklmnopqrstuvwxyz012345",
        command: "curl -H 'authorization: bearer abcdefghijklmnopqrstuvwxyz'",
      },
    ],
    { homeDir: "/Users/you" },
  );
  assert.equal(events[0].tool.includes("sk-"), false);
  assert.equal(events[0].command.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.ok(counts.api_key >= 1);
  assert.ok(counts.bearer >= 1);
  assert.ok(total >= 2);
});

test("redacts a JSON-escaped home directory", () => {
  const homeDir = "C:\\Users\\you";
  const text = JSON.stringify({ path: `${homeDir}\\project\\file.txt` });
  const result = redactText(text, { homeDir });
  assert.equal(result.text.includes("Users"), false);
  assert.equal(result.counts.home_dir, 1);
  assert.match(result.text, /\$HOME/);
});
