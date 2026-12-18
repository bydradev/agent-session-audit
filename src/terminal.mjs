// Terminal output helpers: colour, number and duration formats, and the
// per-call progress lines. Plain ANSI only, no dependency.
//
// Colour is on only when the output stream is a terminal and NO_COLOR is
// unset or empty (https://no-color.org). Anything else (a file, a pipe, a test
// sink) gets plain text with no escape codes at all.

const ESC = "\x1b[";

const CODES = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
};

/** True when `stream` should get colour: a TTY, NO_COLOR empty, TERM not dumb. */
export function colorEnabled(stream, env = process.env) {
  if (!stream?.isTTY) return false;
  if (typeof env.NO_COLOR === "string" && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return true;
}

/**
 * A style object: style.bold("x") etc. return plain strings when colour is
 * off. `style.unicode` says whether block characters are safe for bars.
 */
export function createStyle(stream, env = process.env) {
  const enabled = colorEnabled(stream, env);
  const style = { enabled, unicode: Boolean(stream?.isTTY) };
  for (const [name, [open, close]] of Object.entries(CODES)) {
    style[name] = (text) => (enabled ? `${ESC}${open}m${text}${ESC}${close}m` : String(text));
  }
  style.severity = (severity, text = severity) => {
    if (severity === "blocking") return style.red(text);
    if (severity === "major") return style.yellow(text);
    return style.dim(text);
  };
  return style;
}

/** Strip ANSI escape sequences, for width calculations. */
export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

/** Pad to a visible width, ignoring escape codes. */
export function padVisible(text, width) {
  const visible = stripAnsi(text).length;
  return visible >= width ? text : text + " ".repeat(width - visible);
}

const nf = new Intl.NumberFormat("en-US");

/** 1234567 -> "1,234,567". */
export function formatNumber(n) {
  return nf.format(n);
}

/** Short token counts: 200000 -> "200K", 19533 -> "19.5K", 1000000 -> "1M", 3166800 -> "3.17M". */
export function shortTokens(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(n));
}

/** 48_000 -> "48s"; 161_000 -> "2m 41s". */
export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** Always minutes and seconds, for the ticking line: 12_000 -> "0m 12s". */
function runningDuration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** The label of one Savant call, from the progress event audit.mjs emits. */
export function stepLabel(step) {
  const base =
    step.kind === "repair"
      ? "Repairing ambiguous quotes"
      : step.arm === null || step.arm === undefined
        ? "Reading the whole session"
        : `Reading the first ${shortTokens(step.arm)}`;
  return step.runs > 1 ? `${base} (run ${step.run} of ${step.runs})` : base;
}

function findingsText(count, unverified) {
  const verified = `${count} finding${count === 1 ? "" : "s"}`;
  return unverified ? `${verified}, ${unverified} unverified` : verified;
}

const LABEL_WIDTH = 34;
const TOKENS_WIDTH = 15;
const STATUS_WIDTH = 18;

/**
 * Progress lines for each Savant call. On a terminal the running call's line
 * ticks once a second and is replaced by its final line; elsewhere each call
 * gets a plain "started" line and a "done" line, so logs stay readable.
 *
 * Returns a function taking the events audit.mjs emits:
 *   { phase: "start" | "done" | "fail" | "skip", kind, arm, run, runs,
 *     estimate, findings, unverified, reason, error }
 */
export function createProgress({
  stdout,
  env = process.env,
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const style = createStyle(stdout, env);
  const live = Boolean(stdout?.isTTY);
  let current = null;
  let timer = null;

  const line = (step, status, tail = "") => {
    const tokens = step.estimate ? `${shortTokens(step.estimate)} tokens` : "";
    return `  ${stepLabel(step).padEnd(LABEL_WIDTH)} ${tokens.padEnd(TOKENS_WIDTH)} ${padVisible(status, STATUS_WIDTH)}${tail ? ` ${tail}` : ""}`.trimEnd();
  };
  const stopTimer = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };
  const render = () => {
    if (!current) return;
    const status = style.cyan(`running ${runningDuration(now() - current.started)}`);
    stdout.write(`\r${ESC}2K${line(current.step, status)}`);
  };

  return (event) => {
    const step = { ...event };
    if (event.phase === "start") {
      stopTimer();
      current = { step, started: now() };
      if (live) {
        render();
        timer = setTimer(render, 1000);
        timer?.unref?.();
      } else {
        stdout.write(`${line(step, "started")}\n`);
      }
      return;
    }
    if (event.phase === "skip") {
      stdout.write(`${line(step, style.dim("skipped"), style.dim(event.reason ?? ""))}\n`);
      return;
    }
    const started = current?.started ?? now();
    const elapsed = formatDuration(now() - started);
    stopTimer();
    current = null;
    const prefix = live ? `\r${ESC}2K` : "";
    if (event.phase === "done") {
      const tail = event.kind === "repair" ? "" : findingsText(event.findings ?? 0, event.unverified ?? 0);
      stdout.write(`${prefix}${line(step, style.green(`done in ${elapsed}`), tail)}\n`);
    } else if (event.phase === "fail") {
      stdout.write(`${prefix}${line(step, style.red(`failed after ${elapsed}`))}\n`);
    }
  };
}
