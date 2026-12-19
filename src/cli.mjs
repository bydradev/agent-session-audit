import { existsSync, statSync } from "node:fs";
import { parseArgs as parseNodeArgs } from "node:util";
import os from "node:os";
import { AuditError } from "./errors.mjs";
import { runAudit } from "./audit.mjs";
import { createPrompter } from "./interactive.mjs";
import { searchSessions } from "./search.mjs";
import { runDemo, runGuided, runOwnSession } from "./guided.mjs";
import { createProgress } from "./terminal.mjs";
import { DEFAULT_EFFORT } from "./subq.mjs";

export const USAGE = `Usage: agent-session-audit [options] [<session-file-or-dir>...]

Audits a coding agent's work session against repository rules and its own
transcript with SubQ Savant.

Inputs
  (no arguments)           On a terminal: a guided start. Choose the invented
                           demo or one of your own sessions; the repository and
                           commits are worked out and shown for confirmation.
  <session...>             One or more session transcript files (a lead session
                           plus its subagent sessions), or a session directory.
  --demo <quick|large>     Audit the invented demo session without the menu:
                           quick is about 20K tokens, large about 3.2M tokens
                           with the 1M and 200K comparison. It is generated in
                           a fresh temporary directory and removed afterwards.
                           On a terminal it still asks to continue (unless
                           --yes) and whether to keep the demo files.
  --keep-demo              Keep the generated demo files.
  --search <cli,...|all>   Search these CLIs' session folders instead (omp,
                           claude, codex; all = these three). OpenCode and
                           Antigravity sessions are not supported yet. Without
                           a terminal it only lists the sessions found, with
                           their file paths, and audits none.
  --repo <path>            Repository to read agent rules and the diff from.
  --base <rev>             Base commit for the diff (with --head).
  --head <rev>             Head commit for the diff.
  --pr <number>            Read base, head, title and body from a GitHub PR
                           (its commits must be fetched locally).
  --pr-title <text>        PR title, as an extra claim to check.
  --pr-body <text>         PR body, as an extra claim to check.
  --pr-file <path>         Read the PR title and body from a file.

Narrowing (when the run is too large)
  --lead-only              Drop subagent sessions.
  --window <base>..<head>  Keep only events between two commits.

Request
  --model <id>             Savant model id (default subq-savant-1.4).
  --base-url <url>         API base URL (default https://api.subq.ai/v1).
  --max-context <n>        Context limit in tokens (default 4000000).
  --max-findings <n>       Findings cap (default 50).
  --runs <n>               Run the audit n times and merge the findings (default 1).
  --no-repair              Do not ask Savant for a longer quote when one is ambiguous.
  --timeout <seconds>      Request timeout (default 1800).
  --effort <level>         Reasoning effort: low, high or max (default high).

Output
  --out <dir>              Report directory (default audit-report).
  --json <path>            JSON report path (default <out>/audit.json).
  --html [path]            Write a self-contained HTML report (default: a
                           timestamped file in the OS temp directory).
  --open                   Open the HTML report in the browser (implies --html).
  --compare                Re-run with the transcript cut to 1M and 200K tokens.
  --compare-budgets <csv>  Token budgets for --compare, run largest first
                           (default 1000000,200000).
  --dry-run, --estimate-only
                           Parse, redact and pack; print sizes; make no API call.
  --yes                    Send without the pre-audit confirmation. Without a
                           terminal a real session is sent only with --yes
                           (otherwise nothing is sent, exit 2); --demo and
                           --dry-run need none.
  --format <md|json|both|none>
                           What to save after the audit (default: ask; both
                           without a terminal). --out implies both.
  --quiet                  Print the summary line instead of the full summary
                           (prompts, the request preview, the demo's
                           generating line and the report lines still print).
  --verbose                Print per-stage statistics.
  --help                   Show this help.

Token figures: "One request, estimated" is the size of the full request,
estimated before sending; "All calls, measured" is the API's total across
every call of the run (comparison arms and repair calls included).

Exit codes: 0 no verified findings, a dry run or a --search listing; 1 verified
findings; 2 error, a real session without a terminal and without --yes (nothing
sent), or a session Savant returned without reviewing (after 5 attempts; the
report is still written).
`;

const OPTIONS = {
  repo: { type: "string" },
  base: { type: "string" },
  head: { type: "string" },
  pr: { type: "string" },
  "pr-title": { type: "string" },
  "pr-body": { type: "string" },
  "pr-file": { type: "string" },
  "lead-only": { type: "boolean", default: false },
  window: { type: "string" },
  model: { type: "string", default: "subq-savant-1.4" },
  "base-url": { type: "string", default: "https://api.subq.ai/v1" },
  "max-context": { type: "string", default: "4000000" },
  "max-findings": { type: "string", default: "50" },
  runs: { type: "string", default: "1" },
  "no-repair": { type: "boolean", default: false },
  timeout: { type: "string", default: "1800" },
  effort: { type: "string", default: DEFAULT_EFFORT },
  search: { type: "string" },
  demo: { type: "string" },
  "keep-demo": { type: "boolean", default: false },
  yes: { type: "boolean", default: false },
  format: { type: "string" },
  out: { type: "string" },
  json: { type: "string" },
  compare: { type: "boolean", default: false },
  "compare-budgets": { type: "string", default: "1000000,200000" },
  open: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  "estimate-only": { type: "boolean", default: false },
  quiet: { type: "boolean", default: false },
  verbose: { type: "boolean", default: false },
  help: { type: "boolean", default: false },
};

function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new AuditError(`--${name} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return n;
}

// --html takes an optional path, which node:util parseArgs cannot express.
// Pull it out first: "--html path", "--html=path" or a bare "--html".
function splitHtmlArgs(argv) {
  const rest = [];
  let html = false;
  let htmlPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--html") {
      html = true;
      const next = argv[index + 1];
      // A bare --html must not swallow a session input: take the next token
      // unless it is a .jsonl file or an existing directory. Any other name is
      // the report path, whether or not it already exists.
      const looksLikeInput =
        next !== undefined &&
        (next.endsWith(".jsonl") || (existsSync(next) && statSync(next).isDirectory()));
      if (next !== undefined && !next.startsWith("-") && !looksLikeInput) {
        htmlPath = next;
        index += 1;
      }
    } else if (arg.startsWith("--html=")) {
      html = true;
      const value = arg.slice("--html=".length);
      if (value) htmlPath = value;
    } else {
      rest.push(arg);
    }
  }
  return { argv: rest, html, htmlPath };
}

export function parseArgs(argv) {
  const htmlArgs = splitHtmlArgs(argv);
  let parsed;
  try {
    parsed = parseNodeArgs({ args: htmlArgs.argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new AuditError(`${error.message}\nRun with --help for usage.`);
  }
  const v = parsed.values;
  if (["low", "high", "max"].includes(v.effort) === false) {
    throw new AuditError(`--effort must be low, high or max, got ${JSON.stringify(v.effort)}`);
  }
  let window = null;
  if (v.window) {
    const [base, head] = v.window.split("..");
    if (!base || !head) {
      throw new AuditError(`--window must look like <base>..<head>, got ${JSON.stringify(v.window)}`);
    }
    window = { base, head };
  }
  if (window && !v.repo) {
    throw new AuditError("--window needs --repo: the commit times are read from the repository");
  }
  if (v.demo !== undefined && !["quick", "large"].includes(v.demo)) {
    throw new AuditError(`--demo must be quick or large, got ${JSON.stringify(v.demo)}`);
  }
  if (v.format && !["md", "json", "both", "none"].includes(v.format)) {
    throw new AuditError(`--format must be md, json, both or none, got ${JSON.stringify(v.format)}`);
  }
  return {
    sessions: parsed.positionals,
    repo: v.repo,
    base: v.base,
    head: v.head,
    pr: v.pr ? positiveInt(v.pr, "pr") : null,
    prTitle: v["pr-title"],
    prBody: v["pr-body"],
    prFile: v["pr-file"],
    leadOnly: v["lead-only"],
    window,
    model: v.model,
    baseUrl: v["base-url"].replace(/\/+$/, ""),
    maxContext: positiveInt(v["max-context"], "max-context"),
    maxFindings: positiveInt(v["max-findings"], "max-findings"),
    runs: positiveInt(v.runs, "runs"),
    repair: !v["no-repair"],
    timeoutSeconds: positiveInt(v.timeout, "timeout"),
    effort: v.effort,
    search: v.search ?? null,
    demo: v.demo ?? null,
    keepDemo: v["keep-demo"],
    yes: v.yes,
    format: v.format ?? null,
    outDir: v.out ?? "audit-report",
    outGiven: v.out !== undefined,
    jsonPath: v.json,
    html: htmlArgs.html || v.open,
    htmlPath: htmlArgs.htmlPath,
    open: v.open,
    compare: v.compare,
    compareBudgets: v["compare-budgets"].split(",").map((s) => positiveInt(s.trim(), "compare-budgets")),
    dryRun: v["dry-run"] || v["estimate-only"],
    quiet: v.quiet,
    verbose: v.verbose,
    help: v.help,
  };
}

export const NO_TERMINAL = `agent-session-audit: no terminal to ask in, so there is no guided start.
Pass session files with --yes (or --dry-run to see what would be sent), --search <cli,...|all>
to list sessions, or --demo quick|large; --help lists every flag.
`;

export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let prompter = null;
  let options;
  try {
    options = parseArgs(argv);
    if (options.help) {
      stdout.write(USAGE);
      return 0;
    }
    // No arguments at all and no terminal: say how to run it instead of
    // waiting for input that cannot come.
    prompter = createPrompter({ ...io, stdout });
    if (argv.length === 0 && !prompter) {
      stderr.write(NO_TERMINAL);
      return 2;
    }
    const onProgress = io.onProgress ?? (options.quiet ? undefined : createProgress({ stdout, env }));
    const runIo = { ...io, env, cwd, stdout, stderr, prompter, onProgress };
    if (options.search && options.sessions.length > 0) {
      throw new AuditError("pass either session files or --search, not both");
    }
    if (options.demo) {
      if (options.sessions.length > 0 || options.search) {
        throw new AuditError("--demo audits the invented demo session; drop the session files or --search");
      }
      // The demo may run without --yes because everything it sends is
      // invented. Options that would add the person's own content (PR text,
      // a PR's commits) or narrow by its commits do not belong with it.
      const own = [
        ["--pr", options.pr],
        ["--pr-file", options.prFile],
        ["--pr-title", options.prTitle],
        ["--pr-body", options.prBody],
        ["--window", options.window],
      ].filter(([, value]) => value !== undefined && value !== null && value !== false);
      if (own.length) {
        throw new AuditError(`--demo audits only the invented demo session and its own repository; drop ${own.map(([flag]) => flag).join(", ")}`);
      }
      return await runDemo(options, runIo);
    }
    if (options.sessions.length === 0 && !options.search && prompter) {
      return await runGuided(options, runIo);
    }
    // --search on a terminal: the same own-session flow as the guided start,
    // so the repository, base and head are worked out and confirmed.
    if (options.sessions.length === 0 && options.search && prompter) {
      return await runOwnSession(options, runIo);
    }
    if (options.sessions.length === 0) {
      if (options.search || prompter) {
        const found = await searchSessions({
          search: options.search,
          prompter,
          homeDir: io.homeDir ?? os.homedir(),
          maxContext: options.maxContext,
          stdout,
        });
        // Without a terminal the search only lists: nothing is picked.
        if (found.reason === "listed") return 0;
        if (found.reason === "none-chosen") {
          stdout.write("\nNothing audited. Run agent-session-audit again to choose another session or the demo.\n");
          return 0;
        }
        options = { ...options, sessions: found.inputs };
      } else {
        stderr.write("No terminal: not searching for sessions; pass --search <cli,...|all> or session files.\n");
      }
    }
    if (options.sessions.length === 0) {
      throw new AuditError("no session files given; pass one or more session transcripts or a session directory");
    }
    const result = await runAudit(options, runIo);
    return result.exitCode;
  } catch (error) {
    if (error?.cancelled) {
      // Ctrl-C or Ctrl-D at a prompt: one line, no stack. The prompt line may
      // still hold the cursor, so start on a fresh line.
      stderr.write(`\n${error.message}\n`);
      return error.exitCode ?? 130;
    }
    if (error instanceof AuditError || Number.isInteger(error?.exitCode)) {
      stderr.write(`agent-session-audit: ${error.message}\n`);
      return error.exitCode ?? 2;
    }
    stderr.write(`agent-session-audit: unexpected error: ${error?.stack ?? error}\n`);
    return 2;
  } finally {
    prompter?.close();
  }
}
