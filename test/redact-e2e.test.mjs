// The secret formats the review found in the request and in all three
// reports: none of them may reach the fake server, audit.md, audit.json or
// the HTML report. Every value is invented.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";

const SECRETS = {
  githubFineGrained: `github_pat_11${"A".repeat(20)}_${"b1".repeat(30)}`,
  stripe: `sk_live_${"a1B2".repeat(6)}`,
  npm: `npm_${"aB3".repeat(12)}`,
  googleOauth: `ya29.${"a0AfH6SMB".repeat(3)}`,
  slackWebhook: "https://hooks.slack.com/services/T0000/B0000/XXXXXXXXXXXXXXXXXXXXXXXX",
  urlPassword: "p4ss-w0rd-xyz",
  envPassword: "hunter22-local",
  jsonSecret: "s3cret-json-value",
  toolExport: "hunter22-zzq",
  toolEnvLine: "second-line-pw9",
  toolEnvToken: "third-line-tk9",
  toolYaml: "yaml-pw-777",
  headerKey: "hdr-key-5566aa",
  basicCredential: "dXNlcjpzM2NyZXQ5OQ==",
  flagPassword: "flag-pw-4433",
  curlPassword: "curl-pw-2211",
  lowerPassword: "lower-pw-8877",
  toolHeaderToken: "tool-hdr-tok-99",
  // The key the run sends with, pasted into the session: no pattern matches
  // its shape, so only the literal rule can catch it.
  runKey: "subq-run-key-7Hq2Zx9Lm4Pw",
};

const SECRET_TEXT = [
  `export GITHUB_PAT=${SECRETS.githubFineGrained}`,
  `stripe key ${SECRETS.stripe} and npm ${SECRETS.npm}`,
  `google ${SECRETS.googleOauth}`,
  `curl ${SECRETS.slackWebhook}`,
  `psql postgres://admin:${SECRETS.urlPassword}@db.internal:5432/app`,
  `DB_PASSWORD=${SECRETS.envPassword} npm start`,
  `{"client_secret": "${SECRETS.jsonSecret}"}`,
  `curl -H "X-Api-Key: ${SECRETS.headerKey}" -H "Authorization: Basic ${SECRETS.basicCredential}" -u deploy:${SECRETS.curlPassword} https://api.example`,
  `mysql --password=${SECRETS.flagPassword} app`,
  `db_password=${SECRETS.lowerPassword} ./migrate`,
  `my key is ${SECRETS.runKey}`,
].join("\n");

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

function session(dir) {
  const file = join(dir, "session.jsonl");
  const records = [
    { type: "session", version: 1, sessionId: "sess_secrets", cwd: "/work/app" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-16T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: `Deploy it.\n${SECRET_TEXT}` }] } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-16T10:00:05.000Z", message: { role: "assistant", content: [
      { type: "text", text: "Deployed, all tests pass." },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: `export DB_PASSWORD="${SECRETS.toolExport}" && npm start` } },
      { type: "toolCall", id: "t2", name: "write", arguments: { path: ".env", content: `DB_HOST=x\nDB_PASSWORD=${SECRETS.toolEnvLine}\nAPI_TOKEN=${SECRETS.toolEnvToken}\n` } },
      { type: "toolCall", id: "t3", name: "write", arguments: { path: "config.yml", content: `db:\n  password: ${SECRETS.toolYaml}\n` } },
      { type: "toolCall", id: "t4", name: "bash", arguments: { command: `curl -H "X-Auth-Token: ${SECRETS.toolHeaderToken}" https://api.example` } },
    ] } },
  ];
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  return file;
}

// One finding citing the event with the secrets; its explanation repeats them
// raw, as a model might, so the reports' own redaction is exercised too.
async function fakeSubq() {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(raw);
      const finding = {
        type: "rule_break",
        severity: "major",
        rule: "Never paste credentials into the session.",
        evidence: [{ event_id: "E000001", quote: "Deploy it." }],
        missing_check: "",
        explanation: `The user pasted credentials: ${SECRET_TEXT}`,
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "r", model: "subq-savant-1.4", choices: [{ delta: { content: JSON.stringify({ findings: [finding] }) } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "r", choices: [], usage: { prompt_tokens: 100, completion_tokens: 2_000, total_tokens: 2_100 } })}\n\n`);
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

test("the review's secret formats reach neither the request nor audit.md, audit.json or the HTML report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "redact-e2e-"));
  const subq = await fakeSubq();
  try {
    const out = join(dir, "out");
    const html = join(dir, "report.html");
    const stdout = sink();
    const code = await main([session(dir), "--yes", "--base-url", subq.baseUrl, "--out", out, "--html", html, "--verbose"], {
      stdout,
      stderr: sink(),
      env: { SUBQ_API_KEY: SECRETS.runKey },
    });
    assert.equal(code, 1);
    assert.equal(subq.requests.length, 1);
    const places = {
      request: subq.requests[0],
      "audit.md": readFileSync(join(out, "audit.md"), "utf8"),
      "audit.json": readFileSync(join(out, "audit.json"), "utf8"),
      "report.html": readFileSync(html, "utf8"),
      stdout: stdout.text,
    };
    for (const [place, text] of Object.entries(places)) {
      for (const [name, secret] of Object.entries(SECRETS)) {
        assert.ok(!text.includes(secret), `${name} reached ${place}`);
      }
    }
    // The request still carries the redaction markers, by category.
    for (const marker of ["api_key", "webhook", "url_password", "secret_value", "header"]) {
      assert.ok(places.request.includes(`[REDACTED:${marker}]`), marker);
    }
    const json = JSON.parse(places["audit.json"]);
    // api_key 5: four patterns and the run's own key. secret_value 10: five in
    // the user's text (env, JSON, flag, curl -u, lower case), four in the tool
    // calls' JSON, and the bash call's export once more in its command label.
    // header 4: X-Api-Key and Basic in the user's text, the curl call's
    // X-Auth-Token in its JSON and again in its command label.
    assert.deepEqual(json.redactions.counts, { api_key: 5, webhook: 1, url_password: 1, secret_value: 10, header: 4 });
  } finally {
    subq.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
