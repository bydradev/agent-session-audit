// Terminal output helpers: colour, number and duration formats, and the
// per-call progress lines. Plain ANSI only, no dependency.
//
// Colour is on only when the output stream is a terminal and NO_COLOR is
// unset or empty (https://no-color.org). Anything else (a file, a pipe, a test
// sink) gets plain text with no escape codes at all.

import os from "node:os";
import { redactText } from "./redact.mjs";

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

/**
 * Remove control characters (C0 except tab and newline, DEL, C1, and so ESC)
 * from text that came from a model or a transcript before it is printed, so
 * it cannot move the cursor, recolour or retitle the terminal.
 */
export function cleanText(text) {
  return String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/**
 * Text from a transcript, git or a model, made safe to print on one line
 * before anything is redacted for the request: secrets and the home
 * directory redacted as in the request, control characters removed, and
 * whitespace (newlines and tabs included) folded to single spaces, so a
 * crafted value cannot forge extra rows.
 */
export function safeLine(text, { homeDir = os.homedir() } = {}) {
  // Control characters go first: one inside a secret or the home path would
  // otherwise hide it from the redactor and then be stripped, joining it up.
  return redactText(cleanText(String(text ?? "")), { homeDir }).text.replace(/\s+/g, " ").trim();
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

/**
 * A cut's size is a budget for the session's events only: the rules, the diff
 * and the instructions are added to every request on top. While a cut's
 * estimated request is at most this many times its budget (the demo's 1M cut
 * sends about 1.16M, its 200K cut about 230K), the short label is kept;
 * above it the label names both sizes.
 */
export const CLOSE_RATIO = 1.25;

/** True when a cut's estimated request is close to its budget (see CLOSE_RATIO), or unknown. */
export function requestIsClose(budget, request) {
  return !(Number.isFinite(request) && Number.isFinite(budget) && request > budget * CLOSE_RATIO);
}

/** "200K" or "200K of the session (676K with rules and diff)". */
export function cutSize(budget, request) {
  const size = shortTokens(budget);
  return requestIsClose(budget, request) ? size : `${size} of the session (${shortTokens(request)} with rules and diff)`;
}

/** True when the rules and diff alone (estimated tokens) are larger than a cut's budget. */
export function rulesDiffExceed(budget, rulesDiffTokens) {
  return Number.isFinite(rulesDiffTokens) && Number.isFinite(budget) && rulesDiffTokens > budget;
}

/** The one-line note for a cut whose budget the rules and diff alone exceed. */
export function rulesDiffNote(budget, rulesDiffTokens) {
  const size = shortTokens(budget);
  return `The rules and diff alone are about ${shortTokens(rulesDiffTokens)} tokens (estimated), more than the ${size} cut, so that read is not what a ${size} context could do.`;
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
        : `Reading the first ${requestIsClose(step.arm, step.estimate) ? shortTokens(step.arm) : `${shortTokens(step.arm)} of the session`}`;
  const notes = [];
  if (step.runs > 1) notes.push(`run ${step.run} of ${step.runs}`);
  if (step.kind !== "repair" && step.attempt > 1) notes.push(`attempt ${step.attempt} of ${step.attempts}`);
  return notes.length ? `${base} (${notes.join(", ")})` : base;
}

/**
 * The widest label a step can get: its last run and last attempt. The
 * progress lines pad every label to the widest seen so far (and to the
 * `labelWidth` audit.mjs sends for the whole plan), so the size and status
 * columns stay put when "(attempt 2 of 5)" is added.
 */
export function widestLabel(step) {
  return stepLabel({ ...step, run: step.runs ?? step.run, attempt: step.attempts ?? step.attempt }).length;
}

function findingsText(event) {
  if (event.kind === "repair") {
    const repaired = event.repaired ?? 0;
    return `${repaired} more finding${repaired === 1 ? "" : "s"} verified`;
  }
  // What this call returned, before any matching against the whole-session
  // run; the summary's comparison counts what each cut kept.
  const count = event.findings ?? 0;
  const parts = [`${count} finding${count === 1 ? "" : "s"} reported`];
  if (event.unverified) parts.push(`${event.unverified} unverified`);
  if (event.toRepair) parts.push(`${event.toRepair} to repair`);
  return parts.join(", ");
}

/** Clip a line to `width` visible characters; a clipped line loses its colour. */
function fitWidth(text, width) {
  if (!width || stripAnsi(text).length <= width) return text;
  const plain = stripAnsi(text);
  return `${plain.slice(0, Math.max(0, width - 1))}…`;
}

const LABEL_WIDTH = 34;
const MIN_LABEL_WIDTH = 20;
const TOKENS_WIDTH = 15;
const STATUS_WIDTH = 18;

/** The header above the progress lines: the sizes are estimates of one request. */
export const PROGRESS_HEADER = "  Savant calls (sizes: one request, estimated)";

/**
 * Progress lines for each Savant call. On a terminal the running call's line
 * ticks once a second and is replaced by its final line; elsewhere (a pipe, a
 * file, TERM=dumb) each call gets a plain "started" line and a "done" line,
 * with no cursor movement, so logs stay readable.
 *
 * Returns a function taking the events audit.mjs emits:
 *   { phase: "start" | "done" | "fail" | "skip" | "retry" | "unreviewed" | "wait",
 *     kind, arm, run, runs, attempt, attempts, estimate, findings, unverified,
 *     toRepair, repaired, completionTokens, seconds, reason, error }
 */
export function createProgress({
  stdout,
  env = process.env,
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const style = createStyle(stdout, env);
  const live = Boolean(stdout?.isTTY) && env.TERM !== "dumb";
  let current = null;
  let timer = null;
  let headed = false;
  let labelWidth = LABEL_WIDTH;

  const header = () => {
    if (headed) return;
    headed = true;
    stdout.write(`${style.dim(PROGRESS_HEADER)}\n`);
  };
  const line = (step, status, tail = "") => {
    const tokens = step.estimate ? `${shortTokens(step.estimate)} tokens` : "";
    // On a narrow terminal the label column gives way first (shortened with
    // "…"), so the size and status columns always fit and stay aligned.
    const room = stdout.columns ? stdout.columns - 1 - 2 - 1 - TOKENS_WIDTH - 1 - STATUS_WIDTH : Infinity;
    const width = Math.max(MIN_LABEL_WIDTH, Math.min(labelWidth, room));
    const label = stepLabel(step);
    const shown = label.length > width ? `${label.slice(0, width - 1)}…` : label;
    return `  ${shown.padEnd(width)} ${tokens.padEnd(TOKENS_WIDTH)} ${padVisible(status, STATUS_WIDTH)}${tail ? ` ${tail}` : ""}`.trimEnd();
  };
  // The ticking line must not wrap, or the next redraw cannot replace it.
  const width = () => (stdout.columns ? stdout.columns - 1 : 0);
  const stopTimer = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };
  const render = () => {
    if (!current) return;
    const status = style.cyan(`running ${runningDuration(now() - current.started)}`);
    stdout.write(`\r${ESC}2K${fitWidth(line(current.step, status), width())}`);
  };

  return (event) => {
    const step = { ...event };
    labelWidth = Math.max(labelWidth, Number.isFinite(event.labelWidth) ? event.labelWidth : 0, widestLabel(step));
    header();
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
    if (event.phase === "wait") {
      // Pacing: the request waits so the run stays under SubQ's input tokens
      // per minute. The call's line keeps ticking afterwards.
      const replace = live && current ? `\r${ESC}2K` : "";
      stdout.write(`${replace}${line(step, style.yellow(`waiting ${event.seconds}s`), style.dim("to stay under SubQ's 5M input tokens a minute"))}\n`);
      if (live && current) render();
      return;
    }
    if (event.phase === "skip") {
      // A call can be skipped after its start was shown (the repair prompt
      // turned out too large): replace the ticking line.
      const replace = live && current ? `\r${ESC}2K` : "";
      stopTimer();
      current = null;
      stdout.write(`${replace}${line(step, style.dim("skipped"), style.dim(event.reason ?? ""))}\n`);
      return;
    }
    const started = current?.started ?? now();
    const elapsed = formatDuration(now() - started);
    stopTimer();
    current = null;
    const prefix = live ? `\r${ESC}2K` : "";
    if (event.phase === "retry" || event.phase === "unreviewed") {
      const tokens = typeof event.completionTokens === "number" ? `${formatNumber(event.completionTokens)} output tokens` : "few output tokens";
      const tail =
        event.phase === "retry"
          ? `attempt ${event.attempt} of ${event.attempts} answered at once (empty, ${tokens}); asking again, attempt ${event.attempt + 1} of ${event.attempts}`
          : event.reason
            ? `attempt ${event.attempt} of ${event.attempts} answered at once (${tokens}); not reviewed: ${event.reason}`
            : `attempt ${event.attempt} of ${event.attempts} answered at once too (${tokens}); not reviewed`;
      stdout.write(`${prefix}${line(step, style.yellow(`answered in ${elapsed}`), tail)}\n`);
      return;
    }
    if (event.phase === "done") {
      stdout.write(`${prefix}${line(step, style.green(`done in ${elapsed}`), findingsText(event))}\n`);
    } else if (event.phase === "fail") {
      stdout.write(`${prefix}${line(step, style.red(`failed after ${elapsed}`))}\n`);
    }
  };
}
