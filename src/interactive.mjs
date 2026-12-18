// Interactive prompts, with node:readline/promises only (no dependency).
//
// Everything is injectable through the io object the CLI already takes:
//   io.ask(question) -> answer   a fake question/answer function for tests;
//                                null means end of input (Ctrl-D)
//   io.stdin, io.stdout         the streams a real prompt reads and writes
//   io.isTTY                    overrides the terminal detection
// Without a TTY (and without io.ask) createPrompter returns null and callers
// use their documented default instead of waiting for input that cannot come.
//
// Ctrl-C or Ctrl-D at a prompt, or input that ends, cancels the run with a
// CancelledError (exit 130) instead of a stack trace. A readline interface is
// open only while a question is asked, so between questions (during a Savant
// call) the terminal is not in raw mode and Ctrl-C stops the process.
//
// Between questions the input keeps flowing into a listener that discards it,
// and anything still buffered when a question opens is dropped: an answer is
// only ever taken from what was typed after its question appeared. Without
// that, a stray Enter typed during a run would answer the next question, and
// "Continue?" (consent to send) defaults to yes.

import readline from "node:readline/promises";
import { AuditError } from "./errors.mjs";

/** The person cancelled at a prompt (Ctrl-C, Ctrl-D or end of input). */
export class CancelledError extends AuditError {
  constructor() {
    super("Cancelled.", { exitCode: 130 });
    this.name = "CancelledError";
    this.cancelled = true;
  }
}

const MAX_ATTEMPTS = 5;

/** True when a prompt can be asked: an injected ask function, or a TTY on both ends. */
export function isInteractive(io = {}) {
  if (typeof io.ask === "function") return true;
  if (typeof io.isTTY === "boolean") return io.isTTY;
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  return Boolean(input.isTTY && output.isTTY);
}

export const TYPE_AFTER_PROMPT = "  Type your answer after the question appears.";
// Characters arriving this soon after a prompt is drawn were typed before it.
export const EARLY_MS = 200;
// Shown once, after the second refusal at a prompt: some front-ends (Emacs
// shell-mode, tmux send-keys, some mobile SSH keyboards) send a whole line in
// one write and are refused every time. They are still refused; this says
// what works instead. Ctrl-C still cancels.
export const TYPED_ONLY_HELP =
  "  This answer must be typed key by key in a terminal; a whole line sent at once is refused.\n" +
  "  To run without this question, pass session files with --yes (agent-session-audit <session.jsonl> --yes),\n" +
  "  or for the demo: agent-session-audit --demo quick|large --yes";

/**
 * Ask one question on a fresh readline interface, closed again before
 * returning. An answer line that arrives within `ignoreMs` of the prompt
 * being drawn is discarded and the prompt is drawn again: nobody reads and
 * answers that fast, so it was typed before the question was seen.
 *
 * With `typed: true` consent means typed after the question appears, so a
 * line is refused with a hint and the prompt drawn again when either
 * - all its characters arrived in the same read as its Enter (macOS holds
 *   keys typed before the question until Enter, then delivers them in one
 *   read; a paste or a front-end that sends whole lines does the same), or
 * - any of its characters arrived within EARLY_MS of the prompt being drawn
 *   (Linux delivers a pending partial line when readline switches the
 *   terminal to raw mode, so it shows up right after the prompt).
 * Each redraw starts the windows again.
 */
function askOnce(input, output, question, { ignoreMs = 0, typed = false, now = Date.now } = {}) {
  return new Promise((resolve, reject) => {
    if (input.readableEnded || input.destroyed) {
      reject(new CancelledError());
      return;
    }
    const rl = readline.createInterface({ input, output });
    // Per read from the terminal: was the line empty when it arrived, and how
    // many lines has it completed so far. A non-empty line completed by a read
    // that started on an empty line (or after another line in the same read)
    // was not typed key by key after the prompt.
    const chunk = { startedEmpty: false, linesDone: 0 };
    // Set when characters other than Enter arrive within EARLY_MS of the
    // prompt being drawn; the line they belong to is refused.
    let early = false;
    let drawnAt = 0;
    const onData = (data) => {
      chunk.startedEmpty = rl.line === "";
      chunk.linesDone = 0;
      if (now() - drawnAt < EARLY_MS && /[^\r\n]/.test(String(data))) early = true;
    };
    if (typed) input.prependListener("data", onData);
    let refusals = 0;
    let settled = false;
    const finish = (error, answer) => {
      if (settled) return;
      settled = true;
      input.removeListener("data", onData);
      rl.removeListener("close", onClose);
      rl.close();
      if (error) reject(error);
      else resolve(answer);
    };
    const onClose = () => finish(new CancelledError());
    rl.on("close", onClose);
    rl.on("SIGINT", () => finish(new CancelledError()));
    rl.setPrompt(question);
    const draw = () => {
      drawnAt = now();
      early = false;
      rl.prompt();
    };
    rl.on("line", (line) => {
      const sameRead = typed && line !== "" && (chunk.startedEmpty || chunk.linesDone > 0);
      const typedEarly = typed && line !== "" && early;
      chunk.linesDone += 1;
      if (now() - drawnAt < ignoreMs) {
        draw();
        return;
      }
      if (sameRead || typedEarly) {
        // The one-time help is for front-ends that send whole lines.
        if (sameRead) refusals += 1;
        output.write(`${TYPE_AFTER_PROMPT}\n`);
        if (sameRead && refusals === 2) output.write(`${TYPED_ONLY_HELP}\n`);
        draw();
        return;
      }
      finish(null, line);
    });
    drawnAt = now();
    rl.prompt();
  });
}

// Let input that is already on its way (typed while the event loop was busy
// with synchronous work) arrive and be discarded: wait turns of the event
// loop, two at a time, until two pass with no data (at most forty turns).
async function settleInput(state) {
  for (let turn = 0; turn < 20; turn += 1) {
    state.received = false;
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    if (!state.received) return;
  }
}

/**
 * A prompter over io.ask, or node:readline/promises on a TTY; null when
 * neither is available. `say(text)` writes a line to the prompt's output.
 */
export function createPrompter(io = {}) {
  const output = io.stdout ?? process.stdout;
  const say = (text) => output.write(`${text}\n`);
  if (typeof io.ask === "function") {
    return {
      ask: async (question, options) => {
        const answer = await io.ask(question, options);
        if (answer === null) throw new CancelledError();
        return String(answer ?? "");
      },
      say,
      close() {},
    };
  }
  if (!isInteractive(io)) return null;
  const input = io.stdin ?? process.stdin;
  const state = { received: false };
  const discard = () => {
    state.received = true;
  };
  let closed = false;
  const startDiscarding = () => {
    if (closed || input.readableEnded || input.destroyed) return;
    input.on("data", discard);
    input.resume();
  };
  const stopDiscarding = () => {
    input.removeListener("data", discard);
    input.pause();
    // Drop what arrived before the question was shown (type-ahead).
    while (input.readableLength > 0 && input.read() !== null);
  };
  startDiscarding();
  return {
    ask: async (question, options = {}) => {
      // First let anything typed during synchronous work reach the discarding
      // listener; then drop what is still buffered.
      await settleInput(state);
      stopDiscarding();
      try {
        return await askOnce(input, output, question, { now: io.now, ...options });
      } finally {
        startDiscarding();
      }
    },
    say,
    // Stop reading so the process can exit.
    close() {
      closed = true;
      input.removeListener("data", discard);
      input.pause();
    },
  };
}

/**
 * Ask a yes/no question. An empty answer takes `defaultAnswer`; with
 * `defaultAnswer: null` there is no default and an empty answer asks again
 * (the hint is then "[y/n]"). Anything else but y/n asks again. `ignoreMs`
 * discards answer lines typed within that long of the prompt appearing.
 * Without a default, or with `ignoreMs`, an answer must be typed key by key
 * after the prompt (see askOnce's `typed`).
 */
export async function askYesNo(prompter, question, { defaultAnswer = false, ignoreMs = 0 } = {}) {
  if (!prompter) return defaultAnswer ?? false;
  const hint = defaultAnswer === null ? "[y/n]" : defaultAnswer ? "[Y/n]" : "[y/N]";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const typed = defaultAnswer === null || ignoreMs > 0;
    const answer = (await prompter.ask(`${question} ${hint} `, typed ? { ignoreMs, typed } : undefined)).trim().toLowerCase();
    if (answer === "" && defaultAnswer !== null) return defaultAnswer;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    prompter.say?.(defaultAnswer === null ? "  Please type y or n, then Enter." : "  Please answer y or n.");
  }
  throw new AuditError("no valid answer; answer y or n");
}

/**
 * Ask for one of several choices. `choices` is
 * [{ value, keys: ["m", "md"], label }]; an empty answer takes
 * `defaultChoice`, an unknown one asks again with the valid answers.
 */
export async function askChoice(prompter, question, choices, { defaultChoice } = {}) {
  if (!prompter) return defaultChoice;
  const valid = choices.map((item) => item.keys[0] ?? item.value).join(", ");
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const answer = (await prompter.ask(question)).trim().toLowerCase();
    if (answer === "") return defaultChoice;
    const choice = choices.find((item) => item.value === answer || item.keys.includes(answer));
    if (choice) return choice.value;
    prompter.say?.(`  Please answer one of: ${valid}.`);
  }
  throw new AuditError(`no valid answer; answer one of: ${valid}`);
}

/**
 * Ask for a number from 1 to `count`. Empty takes `defaultValue` (with
 * `defaultValue: null` an empty answer asks again); an answer in
 * `extra` (such as "m" or "none") is returned as is; anything else asks again
 * and says what is valid. Without a default the answer must be typed key by
 * key after the prompt (see askOnce's `typed`).
 */
export async function askNumber(prompter, question, count, { defaultValue = 1, extra = [] } = {}) {
  const range = count === 1 ? "1" : count === 2 ? "1 or 2" : `a number from 1 to ${count}`;
  const valid = `${range}${extra.length ? `, or ${extra.join(" or ")}` : ""}`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const answer = (await prompter.ask(question, defaultValue === null ? { typed: true } : undefined)).trim().toLowerCase();
    if (answer === "" && defaultValue !== null) return defaultValue;
    if (extra.includes(answer)) return answer;
    const value = Number(answer);
    if (/^\d+$/.test(answer) && value >= 1 && value <= count) return value;
    prompter.say?.(`  Please answer ${valid}.`);
  }
  throw new AuditError(`no valid answer; answer ${valid}`);
}
