// End to end: a run whose first answer comes back at once and whose second
// reviews the session writes the per-read table to both audit.md and the
// HTML page, with the attempts and the repair calls of each read.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { buildEvents } from "../src/events.mjs";
import { parseTranscriptFile } from "../src/transcripts/index.mjs";
import { renderPage, select } from "./page-dom.mjs";

const FIXTURE = new URL("./fixtures/omp/normal.jsonl", import.meta.url).pathname;
const { events } = buildEvents([{ path: FIXTURE, source: "lead", records: parseTranscriptFile(FIXTURE).records }]);
const FINDING = {
  type: "rule_break",
  severity: "major",
  rule: "Do not skip the check",
  evidence: [{ event_id: events[0].id, quote: events[0].text.slice(0, Math.min(40, events[0].text.length)) }],
  missing_check: "",
  explanation: "The event shows it.",
};

function sink() {
  let text = "";
  return { write: (chunk) => (text += chunk), get text() { return text; } };
}

// First an empty list in 300 completion tokens (under the 1,000 threshold
// for a request this small: answered at once), then a reviewed answer.
async function fakeSubq() {
  const answers = [{ findings: [], completion: 300 }, { findings: [FINDING], completion: 1_500 }];
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      const answer = answers[Math.min(requests.length, answers.length) - 1];
      const id = `resp_${requests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id, choices: [{ delta: { content: JSON.stringify({ findings: answer.findings }) } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 100, completion_tokens: answer.completion, total_tokens: 100 + answer.completion } })}\n\n`);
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

test("the per-read table is in audit.md and the HTML page, with two attempts after an answer at once", { timeout: 20_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "audit-reads-"));
  const subq = await fakeSubq();
  try {
    const stderr = sink();
    const code = await main([FIXTURE, "--yes", "--base-url", subq.baseUrl, "--out", out, `--html=${join(out, "audit.html")}`], {
      stdout: sink(),
      stderr,
      env: { SUBQ_API_KEY: "test-key" },
    });
    assert.equal(code, 1, stderr.text);
    assert.equal(subq.requests.length, 2);
    const json = JSON.parse(readFileSync(join(out, "audit.json"), "utf8"));
    assert.equal(json.repair, true);
    assert.equal(json.reads.length, 1);

    const markdown = readFileSync(join(out, "audit.md"), "utf8");
    assert.match(markdown, /## Reads\n\n\| Read \| Input tokens \| Output tokens \| Time \| Attempts \| Repair calls \|/);
    assert.match(markdown, /\| Whole session \| 200 \| 1,800 \| [\d.]+ s \| 2 \(1 answered at once\) \| none needed \|/);

    const { app } = renderPage(readFileSync(join(out, "audit.html"), "utf8"));
    const table = select(app, "table", "grid")[0];
    assert.ok(table, "the page has the per-read table");
    const rows = select(table, "tbody")[0].children.map((tr) => tr.children.map((cell) => cell.textContent));
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0][0], rows[0][1], rows[0][2], rows[0][4], rows[0][5]], ["Whole session", "200", "1,800", "2 (1 answered at once)", "none needed"]);
    assert.ok(select(app, "div", "fig").some((fig) => fig.textContent === "2,000All calls, measured200 in, 1,800 out"));
  } finally {
    subq.close();
    rmSync(out, { recursive: true, force: true });
  }
});
