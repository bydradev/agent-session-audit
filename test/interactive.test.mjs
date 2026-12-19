import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { askChoice, askNumber, askYesNo, CancelledError, createPrompter, TYPED_ONLY_HELP } from "../src/interactive.mjs";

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

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Write each key as its own read, as a person typing does.
async function typeKeys(input, text) {
  for (const key of text) {
    input.write(key);
    await tick();
  }
}

// Ask, wait until the prompt is on screen (input before that is type-ahead
// and is discarded on purpose), then act like the person.
async function askAndThen(prompter, terminal, question, act, options) {
  const mark = terminal.text.length;
  const answer = prompter.ask(question, options);
  answer.catch(() => {});
  while (!terminal.text.slice(mark).includes(question)) await tick();
  act();
  return answer;
}

function prompterFor(script) {
  const said = [];
  return { said, prompter: { ask: script.ask, say: (line) => said.push(line) } };
}

test("a readline prompt answers, and the terminal is not left in raw mode between questions", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  assert.equal(await askAndThen(prompter, terminal, "Continue? ", () => terminal.input.write("yes\n")), "yes");
  // Regression: one long-lived interface held raw mode through the Savant
  // call, so Ctrl-C only closed readline instead of stopping the process.
  assert.equal(terminal.input.isRaw, false);
  assert.equal(await askAndThen(prompter, terminal, "Again? ", () => terminal.input.write("n\n")), "n");
  assert.equal(terminal.input.isRaw, false);
});

test("Ctrl-C at a prompt cancels, and so does Ctrl-D or ended input", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  await assert.rejects(askAndThen(prompter, terminal, "Continue? ", () => terminal.input.write("\x03")), CancelledError);
  assert.equal(terminal.input.isRaw, false);

  await assert.rejects(askAndThen(prompter, terminal, "Continue? ", () => terminal.input.write("\x04")), CancelledError);

  await assert.rejects(askAndThen(prompter, terminal, "Continue? ", () => terminal.input.end()), CancelledError);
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
    env: { SUBQ_API_KEY: "test-key" },
  });
  setImmediate(() => terminal.input.end());
  const code = await Promise.race([run, new Promise((_, reject) => setTimeout(() => reject(new Error("main hung")), 2000))]);
  assert.equal(code, 130);
  assert.equal(stderr, "\nCancelled.\n");

  // The injected form: null is end of input.
  let stderrNull = "";
  const codeNull = await main([], { ask: async () => null, stdout: { write() {} }, stderr: { write: (chunk) => (stderrNull += chunk) }, env: { SUBQ_API_KEY: "test-key" } });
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

test("type-ahead never answers a question: input from before it was asked is discarded", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  // Typed before the question, in the same tick (still buffered when it opens).
  terminal.input.write("\n");
  assert.equal(
    await askAndThen(prompter, terminal, "Continue? ", () => terminal.input.write("n\n")),
    "n",
    "a buffered Enter must not answer Continue? with its default",
  );

  // Typed in the gap between questions (during a run): drained, not kept.
  terminal.input.write("j\n");
  await tick();
  await tick();
  const save = "Save the report as [m]arkdown, [j]son, [b]oth or [n]othing? ";
  assert.equal(await askAndThen(prompter, terminal, save, () => terminal.input.write("m\n")), "m");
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
    // Answered after the 200 ms window in which an answer is discarded, and
    // typed key by key (n, then Enter), as a person types.
    [/Continue\? \[Y\/n\] $/, "n\n", { delayMs: 250 }],
  ];
  let seen = 0;
  terminal.output._write = function (chunk, encoding, callback) {
    terminal.output.text = (terminal.output.text ?? "") + chunk;
    const next = answers[0];
    if (next && next[0].test(String(chunk))) {
      answers.shift();
      seen += 1;
      if (next[2]?.gap) terminal.input.write(next[1]);
      else if (next[2]?.delayMs) setTimeout(() => typeKeys(terminal.input, next[1]), next[2].delayMs);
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

test("input still on its way when a question opens (typed during synchronous work) is discarded", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  // Keystrokes typed while the event loop was blocked are not in the stream's
  // buffer yet when ask() is called: they arrive on the next turn, as from the
  // terminal. Regression: the question's own interface read them as the answer.
  setImmediate(() => terminal.input.write("y\n"));
  // The person's real answer comes a moment after the prompt, after the stray line.
  const answer = await askAndThen(prompter, terminal, "Audit which session? ", () => setTimeout(() => terminal.input.write("3\n"), 20));
  assert.equal(answer, "3");
  prompter.close();
});

test("an answer line within the ignore window of the prompt is discarded and the prompt waits", async () => {
  const terminal = fakeTerminal();
  let clock = 1000;
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
  const answer = await askAndThen(
    prompter,
    terminal,
    "Continue? [y/n] ",
    async () => {
      clock += 50;
      terminal.input.write("y\n"); // 50 ms after the prompt: too fast to be an answer
      await tick();
      clock += 200;
      terminal.input.write("n\n");
    },
    { ignoreMs: 200 },
  );
  assert.equal(answer, "n");
  // The prompt was drawn again after the discarded line.
  assert.equal(terminal.text.split("Continue? [y/n] ").length - 1, 2);
  prompter.close();
});

test("a question without a default asks again on an empty answer", async () => {
  const yesNo = prompterFor(scripted("", "", "y"));
  assert.equal(await askYesNo(yesNo.prompter, "Continue?", { defaultAnswer: null }), true);
  assert.deepEqual(yesNo.said, ["  Please type y or n, then Enter.", "  Please type y or n, then Enter."]);
  const empty = scripted("", "", "", "", "");
  await assert.rejects(askYesNo(prompterFor(empty).prompter, "Continue?", { defaultAnswer: null }), /no valid answer/);
  assert.match(empty.asked[0], /Continue\? \[y\/n\] $/);

  const number = prompterFor(scripted("", "2"));
  assert.equal(await askNumber(number.prompter, "Which? ", 3, { defaultValue: null }), 2);
  assert.deepEqual(number.said, ["  Please answer a number from 1 to 3."]);
});

test("an answer whose keys arrive in the same read as its Enter is not taken (it was typed before the question)", async () => {
  for (const [question, ask, typedAnswer] of [
    ["Continue? [y/n] ", (prompter) => askYesNo(prompter, "Continue?", { defaultAnswer: null }), true],
    ["Continue? [Y/n] ", (prompter) => askYesNo(prompter, "Continue?", { defaultAnswer: true, ignoreMs: 200 }), false],
    ["Audit which session? ", (prompter) => askNumber(prompter, "Audit which session? ", 3, { defaultValue: null }), 2],
  ]) {
    const terminal = fakeTerminal();
    let clock = 0;
    const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
    const answer = ask(prompter);
    answer.catch(() => {});
    while (!terminal.text.includes(question)) await tick();
    clock += 1000;
    // A key typed before the question without Enter stays in the terminal's
    // line buffer and arrives with the Enter pressed after the prompt: one read.
    const early = typedAnswer === 2 ? "1\r" : "y\r";
    terminal.input.write(early);
    await tick();
    assert.match(terminal.text, /Type your answer after the question appears\./, question);
    assert.equal(terminal.text.split(question).length - 1, 2, `${question} is drawn again`);
    // Typed key by key after the redrawn prompt (and its 200 ms): taken.
    clock += 1000;
    await typeKeys(terminal.input, typedAnswer === 2 ? "2\r" : typedAnswer ? "y\r" : "n\r");
    assert.equal(await answer, typedAnswer, question);
    prompter.close();
  }
});

test("a pasted answer and its Enter in one read is not taken either, and nor is a second line in that read", async () => {
  const terminal = fakeTerminal();
  let clock = 0;
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
  const answer = askYesNo(prompter, "Continue?", { defaultAnswer: null });
  while (!terminal.text.includes("Continue? [y/n] ")) await tick();
  clock += 1000;
  terminal.input.write("n\ry\r");
  await tick();
  assert.equal(terminal.text.split("Type your answer after the question appears.").length - 1, 2);
  clock += 1000;
  await typeKeys(terminal.input, "n\r");
  assert.equal(await answer, false);
  prompter.close();
});

test("questions with a default still take a whole line in one read", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  const answer = askNumber(prompter, "Choose 1 or 2 [1]: ", 2);
  while (!terminal.text.includes("Choose 1 or 2 [1]: ")) await tick();
  terminal.input.write("2\r");
  assert.equal(await answer, 2);
  assert.doesNotMatch(terminal.text, /Type your answer/);
  prompter.close();
});

test("after the second whole-line refusal at a prompt it says how to proceed, keeps refusing, and Ctrl-C still cancels", async () => {
  const terminal = fakeTerminal();
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true });
  const answer = askYesNo(prompter, "Continue?", { defaultAnswer: null });
  answer.catch(() => {});
  while (!terminal.text.includes("Continue? [y/n] ")) await tick();
  const count = (text) => terminal.text.split(text).length - 1;
  // A front-end that sends each line in one write (tmux send-keys, Emacs shell-mode).
  terminal.input.write("y\r");
  await tick();
  assert.equal(count("Type your answer after the question appears."), 1);
  assert.equal(count("must be typed key by key"), 0);
  terminal.input.write("y\r");
  await tick();
  assert.equal(count("must be typed key by key"), 1);
  assert.match(terminal.text, /pass session files with --yes \(agent-session-audit <session\.jsonl> --yes\)/);
  assert.match(terminal.text, /for the demo: agent-session-audit --demo quick\|large --yes/);
  assert.ok(terminal.text.includes(TYPED_ONLY_HELP));
  terminal.input.write("y\r");
  await tick();
  assert.equal(count("Type your answer after the question appears."), 3, "still refused");
  assert.equal(count("must be typed key by key"), 1, "said once");
  assert.equal(count("Continue? [y/n] "), 4);
  terminal.input.write("\x03");
  await assert.rejects(answer, CancelledError);
  prompter.close();
});

test("keys that arrive within 200 ms of the prompt (Linux delivers a pending partial line then) are refused when Enter comes later", async () => {
  for (const [question, ask, early, later, expected] of [
    ["Continue? [y/n] ", (prompter) => askYesNo(prompter, "Continue?", { defaultAnswer: null, ignoreMs: 200 }), "y", "n", false],
    ["Continue? [Y/n] ", (prompter) => askYesNo(prompter, "Continue?", { defaultAnswer: true, ignoreMs: 200 }), "y", "y", true],
    ["Audit which session? ", (prompter) => askNumber(prompter, "Audit which session? ", 3, { defaultValue: null }), "1", "3", 3],
  ]) {
    const terminal = fakeTerminal();
    let clock = 0;
    const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
    const answer = ask(prompter);
    answer.catch(() => {});
    while (!terminal.text.includes(question)) await tick();
    // Typed before the question, shown right after the prompt is drawn.
    clock += 20;
    terminal.input.write(early);
    await tick();
    // Enter alone, as its own read, well after the window: still refused.
    clock += 1000;
    terminal.input.write("\r");
    await tick();
    assert.equal(terminal.text.split("Type your answer after the question appears.").length - 1, 1, question);
    assert.equal(terminal.text.split(question).length - 1, 2, `${question} is drawn again, empty`);
    assert.doesNotMatch(terminal.text, /must be typed key by key/, "the whole-line help is not for this");
    // Typed after the redrawn prompt's window, key by key: taken.
    clock += 1000;
    await typeKeys(terminal.input, `${later}\r`);
    assert.equal(await answer, expected, question);
    prompter.close();
  }
});

test("each redraw starts the 200 ms window again", async () => {
  const terminal = fakeTerminal();
  let clock = 0;
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
  const answer = askYesNo(prompter, "Continue?", { defaultAnswer: null });
  answer.catch(() => {});
  while (!terminal.text.includes("Continue? [y/n] ")) await tick();
  clock += 1000;
  await typeKeys(terminal.input, "x\r"); // not y or n: asked again with a new prompt
  while (terminal.text.split("Continue? [y/n] ").length - 1 < 2) await tick();
  clock += 50;
  terminal.input.write("y");
  await tick();
  clock += 1000;
  terminal.input.write("\r");
  await tick();
  assert.match(terminal.text, /Type your answer after the question appears\./);
  clock += 1000;
  await typeKeys(terminal.input, "y\r");
  assert.equal(await answer, true);
  prompter.close();
});

test("the redraw after a refusal starts the 200 ms window again within the same question", { timeout: 5000 }, async () => {
  const terminal = fakeTerminal();
  let clock = 0;
  const prompter = createPrompter({ stdin: terminal.input, stdout: terminal.output, isTTY: true, now: () => clock });
  const answer = askYesNo(prompter, "Continue?", { defaultAnswer: null });
  answer.catch(() => {});
  const prompts = () => terminal.text.split("Continue? [y/n] ").length - 1;
  const hints = () => terminal.text.split("Type your answer after the question appears.").length - 1;
  while (prompts() < 1) await tick();
  // First refusal: a key within 200 ms of the prompt, Enter later.
  clock += 50;
  terminal.input.write("y");
  await tick();
  clock += 1000;
  terminal.input.write("\r");
  while (prompts() < 2) await tick();
  assert.equal(hints(), 1);
  // A key within 200 ms of the redraw is early too, so this line is refused as well.
  clock += 50;
  terminal.input.write("y");
  await tick();
  clock += 1000;
  terminal.input.write("\r");
  while (prompts() < 3) await tick();
  assert.equal(hints(), 2);
  // Typed after the window: taken.
  clock += 1000;
  await typeKeys(terminal.input, "y\r");
  assert.equal(await answer, true);
  assert.equal(prompts(), 3);
  prompter.close();
});
