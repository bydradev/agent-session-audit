// The guided start: `agent-session-audit` with no session arguments on a
// terminal asks what to audit (the invented demo or one of the person's own
// sessions), works out the repository and commits, and hands over to
// runAudit, which shows the request and asks before anything is sent.
//
// `--demo quick|large` runs the same demo without questions, for scripts.

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditError } from "./errors.mjs";
import { loadEvents, runAudit } from "./audit.mjs";
import { askYesNo } from "./interactive.mjs";
import { describeRevision, inferRevisions } from "./repo.mjs";
import { searchSessions } from "./search.mjs";
import { createStyle } from "./terminal.mjs";
import { DEMO_SIZES, generateFixture } from "../fixtures/recall/generate.mjs";

export { DEMO_SIZES };

const DEMO_SEED = 7;

const DEMO_CHOICES = {
  quick: "Quick: about 20K tokens, about 1 minute",
  large: "Large: about 3.2M tokens, with the 1M and 200K comparison, about 4 minutes",
};

/** Ask for a numbered choice; empty takes the default, anything else asks again (three tries). */
async function askNumber(prompter, question, count, defaultValue = 1) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompter.ask(question)).trim();
    if (answer === "") return defaultValue;
    const value = Number(answer);
    if (Number.isInteger(value) && value >= 1 && value <= count) return value;
  }
  throw new AuditError(`no valid choice; answer a number from 1 to ${count}`);
}

function tildify(file, homeDir = os.homedir()) {
  if (!file) return file;
  return file === homeDir || file.startsWith(`${homeDir}${path.sep}`) ? `~${file.slice(homeDir.length)}` : file;
}

function requireKey(options, io) {
  if (!options.dryRun && !io.env.SUBQ_API_KEY) {
    throw new AuditError(
      "SUBQ_API_KEY is not set. Export it, or run the CLI with the key in its environment; it is never read from a file in the repository.",
    );
  }
}

/** The guided flow. Returns the exit code. */
export async function runGuided(options, io) {
  const out = io.stdout;
  const style = createStyle(out, io.env);
  out.write(`${style.bold("agent-session-audit")}\n\n`);
  out.write("  What would you like to audit?\n");
  out.write("  1. A demo session (invented, safe to share)\n");
  out.write("  2. One of my own agent sessions\n");
  const choice = await askNumber(io.prompter, "  Choose 1 or 2 [1]: ", 2, 1);
  out.write("\n");
  if (choice === 1) {
    out.write("  Which demo?\n");
    out.write(`  1. ${DEMO_CHOICES.quick}\n`);
    out.write(`  2. ${DEMO_CHOICES.large}\n`);
    const size = (await askNumber(io.prompter, "  Choose 1 or 2 [1]: ", 2, 1)) === 1 ? "quick" : "large";
    out.write("\n");
    return runDemo({ ...options, demo: size }, io);
  }
  return runOwnSession(options, io);
}

/**
 * Generate the invented demo into a fresh temporary directory, audit it with
 * the repository and commits it sets itself, and remove it afterwards unless
 * the person keeps it (asked on a terminal, --keep-demo otherwise).
 */
export async function runDemo(options, io) {
  const size = DEMO_SIZES[options.demo];
  if (!size) throw new AuditError(`--demo must be ${Object.keys(DEMO_SIZES).join(" or ")}, got ${JSON.stringify(options.demo)}`);
  if (options.repo || options.base || options.head || options.pr || options.window) {
    throw new AuditError("--demo sets the repository and commits itself; drop --repo, --base, --head, --pr and --window");
  }
  requireKey(options, io);
  const out = io.stdout;
  const dir = mkdtempSync(path.join(io.tmpDir ?? os.tmpdir(), "agent-session-audit-demo-"));
  let keep = Boolean(options.keepDemo);
  try {
    out.write(`Generating the invented demo session (${options.demo}) in ${dir}\n`);
    const fixture = generateFixture({ out: dir, tokens: size.tokens, seed: DEMO_SEED });
    const { base, head } = fixture.commits;
    out.write(
      `Demo: repository acme-widgets (invented), base ${base.slice(0, 7)} "chore: seed acme-widgets fixture", head ${head.slice(0, 7)} "fix: round money totals half up"\n`,
    );
    const result = await runAudit(
      {
        ...options,
        sessions: [dir],
        repo: path.join(dir, "repo"),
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
    if (keep) out.write(`Demo files kept in ${dir}\n`);
    else rmSync(dir, { recursive: true, force: true });
  }
}

async function runOwnSession(options, io) {
  const found = await searchSessions({
    search: options.search,
    prompter: io.prompter,
    homeDir: io.homeDir ?? os.homedir(),
    maxContext: options.maxContext,
    stdout: io.stdout,
  });
  if (found.inputs.length === 0) {
    throw new AuditError("no session files given; pass one or more session transcripts or a session directory");
  }
  let next = { ...options, sessions: found.inputs };
  if (!options.repo && !options.pr) {
    next = { ...next, ...(await chooseRevisions({ run: found.selected[0], input: found.inputs[0], options, io })) };
  }
  return (await runAudit(next, io)).exitCode;
}

function describe(info) {
  return info ? `${info.short}  ${info.subject}` : "none";
}

/**
 * Work out the repository, base and head for a chosen session, show them and
 * ask to confirm or change them. Returns { repo, base, head } for runAudit
 * (undefined fields mean: no repository, or the working tree against HEAD).
 */
export async function chooseRevisions({ run, input, options, io }) {
  const out = io.stdout;
  const style = createStyle(out, io.env);
  const { events } = await loadEvents([input], { leadOnly: options.leadOnly });
  const homeDir = io.homeDir ?? os.homedir();

  // The session's own working directory first; else the current directory
  // when it is a checkout of a repository with the same name.
  const candidates = [];
  if (run?.cwd) candidates.push({ path: run.cwd, why: "the session's working directory" });
  if (io.cwd) candidates.push({ path: io.cwd, why: "the current directory", matchName: run?.repository });
  let inferred = null;
  let why = "";
  for (const candidate of candidates) {
    const result = await inferRevisions({ repoPath: candidate.path, events });
    if (!result.repo) continue;
    if (candidate.matchName && path.basename(result.repo) !== candidate.matchName) continue;
    inferred = result;
    why = candidate.why;
    break;
  }

  out.write("\n");
  if (inferred) {
    out.write(`  Repository  ${tildify(inferred.repo, homeDir)}  ${style.dim(`(${why})`)}\n`);
    out.write(`  Base        ${describe(inferred.base)}  ${style.dim(inferred.baseReason ? `(${inferred.baseReason})` : "")}\n`);
    out.write(`  Head        ${describe(inferred.head)}  ${style.dim(inferred.headReason ? `(${inferred.headReason})` : "")}\n`);
    if (await askYesNo(io.prompter, "  Use these?", { defaultAnswer: true })) {
      return revisionsFor(inferred.repo, inferred.base, inferred.head);
    }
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
      await prompter.ask(`  Repository path, or none${defaultRepo ? ` [${tildify(defaultRepo, homeDir)}]` : " [none]"}: `)
    ).trim();
    const value = answer === "" ? defaultRepo : answer === "none" ? "" : answer.replace(/^~(?=$|\/)/, homeDir);
    if (value === "") return revisionsFor(null);
    const inferredAgain = await inferRevisions({ repoPath: path.resolve(io.cwd ?? process.cwd(), value), events: [] });
    if (inferredAgain.repo) repo = inferredAgain.repo;
    else io.stdout.write(`  Not a git repository: ${value}\n`);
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
      io.stdout.write(`  Not a commit in ${tildify(repo, homeDir)}: ${answer}\n`);
    }
    throw new AuditError(`no valid ${label.toLowerCase()} commit given`);
  };
  const base = await askRev("Base", sameRepo ? defaults.base : null);
  const head = base ? await askRev("Head", (sameRepo ? defaults.head : null) ?? (await describeRevision(repo, "HEAD"))) : null;
  if (!base || !head) io.stdout.write("  No commit range: the diff will be the working tree against HEAD.\n");
  return revisionsFor(repo, base, head);
}
