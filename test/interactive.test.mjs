import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { askChoice, askNumber, askYesNo, CancelledError, createPrompter } from "../src/interactive.mjs";

// A terminal-like input and output, so readline runs in terminal mode and
// would put the input into raw mode.
function fakeTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode) => {
    input.isRaw = mode;
    return input;
  };
  let text = "";
  const output = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk;
      callback();
    },
  });
  output.isTTY = true;
  output.columns = 100;
  return { input, output, get text() { return text; } };
}

function scripted(...answers) {
  const queue = [...answers];
  const asked = [];
  return {
    asked,
    said: [],
    ask: async (question) => {
      asked.push(question);
      return queue.length ? queue.shift() : "";
    },
  };
}

function prompterFor(script) {
  const said = [];
  return { said, prompter: { ask: script.ask, say: (line) => said.push(line) } };
}

test("a readline prompt answers, and the terminal is not left in raw mode between questions", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  const answer = prompter.ask("Continue? ");
  setImmediate(() => terminal.input.write("yes\n"));
  assert.equal(await answer, "yes");
  // Regression: one long-lived interface held raw mode through the Savant
  // call, so Ctrl-C only closed readline instead of stopping the process.
  assert.equal(terminal.input.isRaw, false);
  const second = prompter.ask("Again? ");
  setImmediate(() => terminal.input.write("n\n"));
  assert.equal(await second, "n");
  assert.equal(terminal.input.isRaw, false);
});

test("Ctrl-C at a prompt cancels, and so does Ctrl-D or ended input", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  const interrupted = prompter.ask("Continue? ");
  setImmediate(() => terminal.input.write("\x03"));
  await assert.rejects(interrupted, CancelledError);
  assert.equal(terminal.input.isRaw, false);

  const eof = prompter.ask("Continue? ");
  setImmediate(() => terminal.input.write("\x04"));
  await assert.rejects(eof, CancelledError);

  const ended = prompter.ask("Continue? ");
  setImmediate(() => terminal.input.end());
  await assert.rejects(ended, CancelledError);
  // Input that has already ended settles at once instead of leaving a promise
  // that never resolves (Node's exit 13).
  await assert.rejects(prompter.ask("Continue? "), CancelledError);
});

test("main turns a cancel at a prompt into one line and exit 130, with no stack", async () => {
  const terminal = fakeTerminal();
  let stderr = "";
  const run = main([], {
    stdin: terminal.input,
    stdout: terminal.output,
    stderr: { write: (chunk) => (stderr += chunk) },
    isTTY: true,
    env: {},
  });
  setImmediate(() => terminal.input.end());
  const code = await Promise.race([run, new Promise((_, reject) => setTimeout(() => reject(new Error("main hung")), 2000))]);
  assert.equal(code, 130);
  assert.equal(stderr, "\nCancelled.\n");

  // The injected form: null is end of input.
  let stderrNull = "";
  const codeNull = await main([], { ask: async () => null, stdout: { write() {} }, stderr: { write: (chunk) => (stderrNull += chunk) }, env: {} });
  assert.equal(codeNull, 130);
  assert.doesNotMatch(stderrNull, /unexpected error|at /);
});

test("invalid answers are asked again with what is valid", async () => {
  const numbers = prompterFor(scripted("3", "x", "2"));
  assert.equal(await askNumber(numbers.prompter, "Choose 1 or 2 [1]: ", 2), 2);
  assert.deepEqual(numbers.said, ["  Please answer 1 or 2.", "  Please answer 1 or 2."]);

  const paging = prompterFor(scripted("0", "m"));
  assert.equal(await askNumber(paging.prompter, "Which? ", 20, { extra: ["m", "none"] }), "m");
  assert.deepEqual(paging.said, ["  Please answer a number from 1 to 20, or m or none."]);

  const yesNo = prompterFor(scripted("maybe", "Y"));
  assert.equal(await askYesNo(yesNo.prompter, "Continue?", { defaultAnswer: false }), true);
  assert.deepEqual(yesNo.said, ["  Please answer y or n."]);

  const choice = prompterFor(scripted("pdf", "j"));
  const choices = [
    { value: "md", keys: ["m"] },
    { value: "json", keys: ["j"] },
  ];
  assert.equal(await askChoice(choice.prompter, "Save? ", choices, { defaultChoice: "md" }), "json");
  assert.deepEqual(choice.said, ["  Please answer one of: m, j."]);

  const stubborn = prompterFor(scripted("x", "x", "x", "x", "x"));
  await assert.rejects(askNumber(stubborn.prompter, "Choose: ", 2), /no valid answer; answer 1 or 2/);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("type-ahead never answers a question: input from before it was asked is discarded", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  // Typed before the question, in the same tick (still buffered when it opens).
  terminal.input.write("\n");
  const first = prompter.ask("Continue? ");
  setImmediate(() => terminal.input.write("n\n"));
  assert.equal(await first, "n", "a buffered Enter must not answer Continue? with its default");

  // Typed in the gap between questions (during a run): drained, not kept.
  terminal.input.write("j\n");
  await tick();
  await tick();
  const second = prompter.ask("Save the report as [m]arkdown, [j]son, [b]oth or [n]othing? ");
  setImmediate(() => terminal.input.write("m\n"));
  assert.equal(await second, "m");
  // Between questions the terminal is in cooked mode (Ctrl-C raises SIGINT).
  assert.equal(terminal.input.isRaw, false);
  prompter.close();
  assert.equal(terminal.input.isPaused(), true, "close() stops reading so the process can exit");
  terminal.input.write("x");
  await tick();
  assert.equal(terminal.input.readableLength, 1, "nothing reads the input after close()");
});

test("a stray Enter during the demo set-up does not consent to sending", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    response.writeHead(500).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = mkdtempSync(join(tmpdir(), "guided-root-"));
  const terminal = fakeTerminal();
  // Answer each question when it appears; while the demo is being generated
  // (between questions) the person double-taps Enter.
  const answers = [
    [/Choose 1 or 2 \[1\]: $/, "1\n"],
    [/Choose 1 or 2 \[1\]: $/, "1\n"],
    [/Generating the invented demo session/, "\n", { gap: true }],
    [/Continue\? \[Y\/n\] $/, "n\n"],
  ];
  let seen = 0;
  terminal.output._write = function (chunk, encoding, callback) {
    terminal.output.text = (terminal.output.text ?? "") + chunk;
    const next = answers[0];
    if (next && next[0].test(String(chunk))) {
      answers.shift();
      seen += 1;
      if (next[2]?.gap) terminal.input.write(next[1]);
      else setImmediate(() => terminal.input.write(next[1]));
    }
    callback();
  };
  try {
    let stderr = "";
    const code = await main(["--base-url", `http://127.0.0.1:${server.address().port}/v1`], {
      stdin: terminal.input,
      stdout: terminal.output,
      stderr: { write: (chunk) => (stderr += chunk) },
      isTTY: true,
      env: { SUBQ_API_KEY: "test-key" },
      tmpDir: root,
    });
    assert.equal(seen, 4, terminal.output.text);
    assert.equal(code, 0, stderr);
    assert.match(terminal.output.text, /Aborted: nothing was sent/);
    assert.equal(requests, 0);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
