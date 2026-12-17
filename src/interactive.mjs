// Interactive prompts, with node:readline/promises only (no dependency).
//
// Everything is injectable through the io object the CLI already takes:
//   io.ask(question) -> answer   a fake question/answer function for tests
//   io.stdin, io.stdout         the streams a real prompt reads and writes
//   io.isTTY                    overrides the terminal detection
// Without a TTY (and without io.ask) createPrompter returns null and callers
// use their documented default instead of waiting for input that cannot come.

import readline from "node:readline/promises";

/** True when a prompt can be asked: an injected ask function, or a TTY on both ends. */
export function isInteractive(io = {}) {
  if (typeof io.ask === "function") return true;
  if (typeof io.isTTY === "boolean") return io.isTTY;
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  return Boolean(input.isTTY && output.isTTY);
}

/**
 * A prompter over io.ask, or node:readline/promises on a TTY; null when
 * neither is available. `close()` releases the readline interface.
 */
export function createPrompter(io = {}) {
  if (typeof io.ask === "function") {
    return {
      ask: async (question) => String((await io.ask(question)) ?? ""),
      close() {},
    };
  }
  if (!isInteractive(io)) return null;
  const rl = readline.createInterface({
    input: io.stdin ?? process.stdin,
    output: io.stdout ?? process.stdout,
  });
  return { ask: (question) => rl.question(question), close: () => rl.close() };
}

/** Ask a yes/no question. An empty answer takes `defaultAnswer`. */
export async function askYesNo(prompter, question, { defaultAnswer = false } = {}) {
  if (!prompter) return defaultAnswer;
  const hint = defaultAnswer ? "[Y/n]" : "[y/N]";
  const answer = (await prompter.ask(`${question} ${hint} `)).trim().toLowerCase();
  if (answer === "") return defaultAnswer;
  return answer === "y" || answer === "yes";
}

/**
 * Ask for one of several choices. `choices` is
 * [{ value, keys: ["m", "md"], label }]; an unknown or empty answer takes
 * `defaultChoice`.
 */
export async function askChoice(prompter, question, choices, { defaultChoice } = {}) {
  if (!prompter) return defaultChoice;
  const answer = (await prompter.ask(question)).trim().toLowerCase();
  if (answer === "") return defaultChoice;
  const choice = choices.find((item) => item.value === answer || item.keys.includes(answer));
  return choice ? choice.value : defaultChoice;
}
