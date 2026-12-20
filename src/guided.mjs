// The guided start: `agent-session-audit` with no session arguments on a
// terminal asks what to audit (the invented demo or one of the person's own
// sessions), works out the repository and commits, and hands over to
// runAudit, which shows the request and asks before anything is sent.
//
// `--demo quick|large` runs the same demo without the menu, for scripts; on a
// terminal it still asks "Continue?" (unless --yes) and whether to keep the files.

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditError, MISSING_KEY } from "./errors.mjs";
import { loadEvents, runAudit } from "./audit.mjs";
import { askNumber, askYesNo } from "./interactive.mjs";
import { describeRevision, inferRevisions, sessionClues } from "./repo.mjs";
import { leadOnlyRun, searchSessions } from "./search.mjs";
import { OUTPUT_RESERVE } from "./subq.mjs";
import { createStyle, safeLine, shortTokens } from "./terminal.mjs";
import { DEMO_SIZES, generateFixture } from "../fixtures/recall/generate.mjs";

export { DEMO_SIZES };

const DEMO_SEED = 7;

const DEMO_CHOICES = {
  quick: "Quick: about 20K tokens, about 1 minute",
  large: "Large: about 3.2M tokens, with the 1M and 200K comparison, about 4 minutes",
};

function tildify(file, homeDir = os.homedir()) {
  if (!file) return file;
  return file === homeDir || file.startsWith(`${homeDir}${path.sep}`) ? `~${file.slice(homeDir.length)}` : file;
}

function requireKey(options, io) {
  if (!options.dryRun && !io.env.SUBQ_API_KEY) throw new AuditError(MISSING_KEY);
}

/** The guided flow. Returns the exit code. */
export async function runGuided(options, io) {
  // Before the first menu: without a key every path but --dry-run would stop
  // after the questions, so say how to set it now.
  requireKey(options, io);
  const out = io.stdout;
  const style = createStyle(out, io.env);
  out.write(`${style.bold("agent-session-audit")}\n\n`);
  out.write("  What would you like to audit?\n");
  out.write("  1. A demo session (invented, safe to share)\n");
  out.write("  2. One of my own agent sessions\n");
  const choice = await askNumber(io.prompter, "  Choose 1 or 2 [1]: ", 2);
  out.write("\n");
  if (choice === 1) {
    out.write("  Which demo?\n");
    out.write(`  1. ${DEMO_CHOICES.quick}\n`);
    out.write(`  2. ${DEMO_CHOICES.large}\n`);
    const size = (await askNumber(io.prompter, "  Choose 1 or 2 [1]: ", 2)) === 1 ? "quick" : "large";
    out.write("\n");
    return runDemo({ ...options, demo: size }, io);
  }
  return runOwnSession(options, io);
}

/**
 * Generate the invented demo into a fresh temporary directory, audit it with
 * the repository and commits it sets itself, and remove it afterwards unless
 * the person keeps it (asked on a terminal, --keep-demo otherwise). Ctrl-C,
 * SIGHUP, SIGTERM or an exit during the run remove it too.
 */
export async function runDemo(options, io) {
  const size = DEMO_SIZES[options.demo];
  if (!size) throw new AuditError(`--demo must be ${Object.keys(DEMO_SIZES).join(" or ")}, got ${JSON.stringify(options.demo)}`);
  if (options.repo || options.base || options.head || options.pr || options.window) {
    throw new AuditError("--demo sets the repository and commits itself; drop --repo, --base, --head, --pr and --window");
  }
  // The demo may run without --yes because everything it sends is invented;
  // PR text is the person's own, so it is refused here too, which covers the
  // demo chosen at the guided start as well as --demo.
  const own = [
    ["--pr-file", options.prFile],
    ["--pr-title", options.prTitle],
    ["--pr-body", options.prBody],
  ].filter(([, value]) => value !== undefined && value !== null && value !== false);
  if (own.length) {
    throw new AuditError(`the demo audits only the invented demo session and its own repository; drop ${own.map(([flag]) => flag).join(", ")}`);
  }
  requireKey(options, io);
  const out = io.stdout;
  const proc = io.process ?? process;
  const dir = mkdtempSync(path.join(io.tmpDir ?? os.tmpdir(), "agent-session-audit-demo-"));
  let keep = Boolean(options.keepDemo);
  const remove = () => {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  };
  // Between prompts the terminal is not in raw mode, so Ctrl-C during a
  // Savant call arrives as SIGINT; a closed terminal sends SIGHUP and kill
  // sends SIGTERM. Clean up, then stop with the code the default would give
  // (128 + the signal number). Any other way out of the process (an exit
  // from elsewhere, an uncaught error) still removes the directory on exit.
  const SIGNAL_CODES = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 };
  const handlers = Object.entries(SIGNAL_CODES).map(([signal, code]) => {
    const handler = () => {
      remove();
      (io.stderr ?? process.stderr).write(`\nCancelled.${keep ? ` Demo files kept in ${dir}` : ""}\n`);
      proc.exit(code);
    };
    proc.once(signal, handler);
    return [signal, handler];
  });
  handlers.push(["exit", remove]);
  proc.once("exit", remove);
  try {
    out.write(`Generating the invented demo session (${options.demo}) in ${dir}\n`);
    const fixture = generateFixture({ out: dir, tokens: size.tokens, seed: DEMO_SEED });
    const { base, head, baseSubject, headSubject } = fixture.commits;
    out.write(
      `Demo: repository acme-widgets (invented), base ${base.slice(0, 7)} "${baseSubject}", head ${head.slice(0, 7)} "${headSubject}"\n`,
    );
    const result = await runAudit(
      {
        ...options,
        sessions: [dir],
        repo: path.join(dir, "repo"),
        // A display name for the demo repository. Nothing on this branch reads
        // it (runAudit ignores unknown options); it is passed for the report
        // code that names the repository.
        repoName: "acme-widgets (invented)",
        // The session is generated, so "Continue?" may default to yes; for
        // anyone's own session it has no default.
        inventedSession: true,
        // A session Savant never reviewed is shown as a plain message here.
        guided: true,
        base,
        head,
        compare: options.compare || size.compare,
      },
      io,
    );
    if (!keep && io.prompter && !result.aborted) {
      keep = await askYesNo(io.prompter, `Keep the demo files (session and repository) in ${dir}?`, { defaultAnswer: false });
    }
    return result.exitCode;
  } finally {
    for (const [event, handler] of handlers) proc.removeListener(event, handler);
    if (keep) out.write(`Demo files kept in ${dir}\n`);
    else remove();
  }
}

/**
 * One of the person's own sessions: search (per CLI, or the CLIs --search
 * names), pick one, work out and confirm the repository, base and head
 * (unless --repo or --pr gives them), then audit.
 */
export async function runOwnSession(options, io) {
  requireKey(options, io);
  const found = await searchSessions({
    search: options.search,
    prompter: io.prompter,
    homeDir: io.homeDir ?? os.homedir(),
    maxContext: options.maxContext,
    stdout: io.stdout,
    env: io.env,
  });
  if (found.inputs.length === 0) {
    if (found.reason === "none-chosen") {
      io.stdout.write("\nNothing audited. Run agent-session-audit again to choose another session or the demo.\n");
      return 0;
    }
    io.stdout.write(
      "\nNo sessions found in the folders searched. Run agent-session-audit again and choose the demo,\n" +
        "search another CLI, or pass a session file: agent-session-audit <session.jsonl>\n",
    );
    return 2;
  }
  let next = { ...options, sessions: found.inputs };
  if (!options.repo && !options.pr) {
    next = { ...next, ...(await chooseRevisions({ run: found.selected[0], input: found.inputs[0], options, io })) };
  }
  let run = found.selected[0];
  // --lead-only narrows the run: size it (and the compare question) by the lead.
  if (next.leadOnly && run?.children?.length) run = leadOnlyRun(run, { maxContext: next.maxContext });
  // Over the limit already by the listing's estimate: offer the lead session
  // alone before the compare question, which then goes by the lead's size.
  if (run?.fit === "over" && !next.leadOnly) {
    const offer = await offerLeadOnly({ run, options: next, io });
    // A refusal quits here, without preparing the audit again.
    if (offer?.refused) throw overLimitStop(run, next);
    // Nothing to offer: the packer stops it as before, with the --window and
    // --lead-only message, before anything is sent (no compare question).
    if (!offer) return (await runAudit({ ...next, guided: true }, io)).exitCode;
    next = { ...next, leadOnly: true };
    run = offer.lead;
  }
  // The compare question is asked once; a later lead-only retry keeps the
  // answer, with only the cuts the lead is still larger than.
  let compare = null;
  const audit = async (opts, forRun) => {
    if (!opts.compare) {
      if (compare === null) compare = await askCompare({ run: forRun, options: opts, io });
      else if (compare) compare = compareCuts(forRun, opts).length > 0;
    }
    // guided: a session Savant never reviewed is shown as a plain message.
    return (await runAudit({ ...opts, compare: opts.compare || compare === true, guided: true }, io)).exitCode;
  };
  try {
    return await audit(next, run);
  } catch (error) {
    // Over the limit once the rules and the diff are added: the same offer.
    if (!error?.overLimit || next.leadOnly) throw error;
    const offer = await offerLeadOnly({ run, options: next, io });
    if (!offer?.lead) throw error;
    return audit({ ...next, leadOnly: true }, offer.lead);
  }
}

// The stop after "n" at the lead-only offer: the packer's flags, exit 2.
function overLimitStop(run, options) {
  return new AuditError(
    `the session is about ${shortTokens(run.tokens)} tokens (one request, estimated before rules and the diff), which with ` +
      `${OUTPUT_RESERVE.toLocaleString("en-US")} reserved for the response is over the ` +
      `${(options.maxContext ?? 4_000_000).toLocaleString("en-US")} token context limit. Narrow the session and retry:\n` +
      "  --window <base>..<head>  keep the events between two commits\n" +
      "  --lead-only             keep the lead session and drop its subagents",
  );
}

/**
 * A session over the limit, in the guided flow: offer to audit the lead
 * session alone (with its estimated size), or quit. Returns { lead } (the
 * lead's run, sized) when chosen, { refused: true } for an explicit no, and
 * null when there is nothing to offer: no terminal, --yes, no subagent files,
 * or the lead alone still over the limit (then it says so). The answer
 * follows the own-session consent rules: typed, no default, 200 ms window.
 */
export async function offerLeadOnly({ run, options, io }) {
  if (!io.prompter || options.yes || !run?.children?.length) return null;
  const lead = leadOnlyRun(run, { maxContext: options.maxContext });
  const size = `${lead.estimated === "rough" ? "~" : ""}${shortTokens(lead.tokens)} tokens`;
  io.stdout.write(`\n  The session with its ${run.children.length === 1 ? "subagent file" : `${run.children.length} subagent files`} is over the context limit.\n`);
  if (lead.fit === "over") {
    io.stdout.write(`  The lead session alone is ${size}, still over the limit.\n`);
    return null;
  }
  io.stdout.write(`  The lead session alone is ${size} (one request, estimated before rules and the diff): ${lead.fit}.\n`);
  const yes = await askYesNo(io.prompter, "  Audit the lead session only? n quits.", { defaultAnswer: null, ignoreMs: 200 });
  return yes ? { lead } : { refused: true };
}

/** The comparison cuts a run's events are larger than, largest first (runAudit's skip rule). */
function compareCuts(run, options) {
  const budgets = [...(options.compareBudgets ?? [1_000_000, 200_000])].sort((a, b) => b - a);
  const size = run?.transcriptTokens ?? run?.tokens;
  return budgets.filter((budget) => Number.isFinite(size) && size > budget);
}

/**
 * Asked before the request preview, so the preview lists every call and
 * "Continue?" covers them: also audit shorter reads of the session (the
 * comparison cuts it is larger than)? Only when at least one cut would run,
 * and not when --compare already says so, with --yes or --dry-run. Like the
 * other own-session consent questions it has no default and the answer must
 * be typed after it appears. The size is the narrowed run's (the lead's with
 * --lead-only); with --window the window is not known yet, so the count stays
 * "up to".
 */
export async function askCompare({ run, options, io }) {
  if (options.compare || options.yes || options.dryRun || !io.prompter) return false;
  // runAudit skips a cut at least as large as the transcript's events; the
  // listing's figure is close to its, so the count below is "up to".
  const cuts = compareCuts(run, options);
  if (cuts.length === 0) return false;
  const labels = cuts.map((budget) => shortTokens(budget));
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0];
  const calls = cuts.length * (options.runs ?? 1);
  io.stdout.write("\n");
  return askYesNo(
    io.prompter,
    `  Also compare with shorter reads (the first ${list} tokens)? It adds up to ${calls === 1 ? "1 call" : `${calls} calls`}.`,
    { defaultAnswer: null, ignoreMs: 200 },
  );
}

function describe(info, homeDir) {
  return info ? `${safeLine(info.short, { homeDir })}  ${safeLine(info.subject, { homeDir })}` : "none";
}

/**
 * Work out the repository, base and head for a chosen session, show them and
 * ask to confirm or change them. Returns { repo, base, head } for runAudit
 * (undefined fields mean: no repository, or the working tree against HEAD).
 */
export async function chooseRevisions({ run, input, options, io }) {
  const out = io.stdout;
  const style = createStyle(out, io.env);
  // The listing already parsed the session for its size and kept the clues.
  const clues = run?.clues ?? sessionClues((await loadEvents([input], { leadOnly: options.leadOnly })).events);
  const homeDir = io.homeDir ?? os.homedir();

  // The session's own working directory first; else the current directory
  // when it is a checkout of a repository with the same name.
  const candidates = [];
  if (run?.cwd) candidates.push({ path: run.cwd, why: "the session's working directory" });
  if (io.cwd) candidates.push({ path: io.cwd, why: "the current directory", matchName: run?.repository });
  let inferred = null;
  let why = "";
  let unborn = null;
  for (const candidate of candidates) {
    const result = await inferRevisions({ repoPath: candidate.path, clues });
    if (result.unborn && !candidate.matchName) unborn ??= result.unborn;
    if (!result.repo) continue;
    if (candidate.matchName && path.basename(result.repo) !== candidate.matchName) continue;
    inferred = result;
    why = candidate.why;
    break;
  }

  out.write("\n");
  if (inferred) {
    // Printed before the audit redacts anything: git and transcript text goes
    // through the same redactor, on one line each.
    out.write(`  Repository  ${safeLine(tildify(inferred.repo, homeDir), { homeDir })}  ${style.dim(`(${why})`)}\n`);
    out.write(`  Base        ${describe(inferred.base, homeDir)}  ${style.dim(inferred.baseReason ? `(${safeLine(inferred.baseReason, { homeDir })})` : "")}\n`);
    out.write(`  Head        ${describe(inferred.head, homeDir)}  ${style.dim(inferred.headReason ? `(${safeLine(inferred.headReason, { homeDir })})` : "")}\n`);
    if (inferred.note) out.write(`  Note: ${safeLine(inferred.note, { homeDir })}\n`);
    if (await askYesNo(io.prompter, "  Use these?", { defaultAnswer: true })) {
      return revisionsFor(inferred.repo, inferred.base, inferred.head);
    }
  } else if (unborn) {
    out.write(`  Repository  none found  ${style.dim(`(${safeLine(tildify(unborn, homeDir), { homeDir })} has no commits yet)`)}\n`);
  } else {
    out.write(`  Repository  none found  ${style.dim("(the session's working directory is not a git repository on this machine)")}\n`);
  }
  return askRevisions({ io, defaults: inferred });
}

// runAudit takes both commits or neither (neither: the working tree against HEAD).
function revisionsFor(repo, base, head) {
  if (!repo) return { repo: undefined, base: undefined, head: undefined };
  if (base && head) return { repo, base: base.sha, head: head.sha };
  return { repo, base: undefined, head: undefined };
}

async function askRevisions({ io, defaults }) {
  const prompter = io.prompter;
  const homeDir = io.homeDir ?? os.homedir();
  const defaultRepo = defaults?.repo ?? "";
  let repo = null;
  for (let attempt = 0; attempt < 3 && repo === null; attempt += 1) {
    const answer = (
      await prompter.ask(`  Repository path, or none${defaultRepo ? ` [${safeLine(tildify(defaultRepo, homeDir), { homeDir })}]` : " [none]"}: `)
    ).trim();
    const value = answer === "" ? defaultRepo : answer === "none" ? "" : answer.replace(/^~(?=$|\/)/, homeDir);
    if (value === "") return revisionsFor(null);
    const inferredAgain = await inferRevisions({ repoPath: path.resolve(io.cwd ?? process.cwd(), value), events: [] });
    if (inferredAgain.repo) repo = inferredAgain.repo;
    else if (inferredAgain.unborn) io.stdout.write(`  ${safeLine(value, { homeDir })} has no commits yet. Give a path to a git checkout with commits, or none.\n`);
    else io.stdout.write(`  Not a git repository: ${safeLine(value, { homeDir })}. Give a path to a git checkout, or none.\n`);
  }
  if (repo === null) throw new AuditError("no repository given");
  const sameRepo = defaults?.repo === repo;
  const askRev = async (label, fallback) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const hint = fallback ? ` [${fallback.short}]` : " [none]";
      const answer = (await prompter.ask(`  ${label} commit${hint}: `)).trim();
      if (answer === "") return fallback ?? null;
      if (answer === "none") return null;
      const info = await describeRevision(repo, answer);
      if (info) return info;
      io.stdout.write(`  Not a commit in ${safeLine(tildify(repo, homeDir), { homeDir })}: ${safeLine(answer, { homeDir })}. Give a hash, branch or tag, or none.\n`);
    }
    throw new AuditError(`no valid ${label.toLowerCase()} commit given`);
  };
  const base = await askRev("Base", sameRepo ? defaults.base : null);
  const head = base ? await askRev("Head", (sameRepo ? defaults.head : null) ?? (await describeRevision(repo, "HEAD"))) : null;
  if (!base || !head) io.stdout.write("  No commit range: the diff will be the working tree against HEAD.\n");
  return revisionsFor(repo, base, head);
}
