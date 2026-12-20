// Local session search across the documented session roots of the CLIs that
// have a transcript parser (OMP, Claude Code, Codex). OpenCode and Antigravity
// are named so --search accepts them, and said to be not supported yet.
//
// Finding sessions reads file layout and metadata only: sizes, dates and the
// cwd recorded in a session header (shown as a repository basename, never a
// full local path). Sizes for the rows on screen are then estimated with the
// transcript parsers, so the listed tokens are close to the request that would
// be sent; nothing is printed from the transcripts but the repository name.
//
// The interactive listing is largest first, 20 rows a page: long sessions are
// where a whole-session read matters, and those over 1M estimated tokens are
// marked. Without a terminal nothing is picked: the sessions found are listed
// with their file paths, and auditing one needs its files named.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AuditError } from "./errors.mjs";
import { askNumber, askYesNo } from "./interactive.mjs";
import { OUTPUT_RESERVE } from "./subq.mjs";
import { estimateTokens } from "./tokens.mjs";
import { createStyle, safeLine, shortTokens } from "./terminal.mjs";
import { buildEvents } from "./events.mjs";
import { packRequest } from "./pack.mjs";
import { sessionClues } from "./repo.mjs";
import {
  detectFormat,
  formats,
  headerEntries,
  readHeaderRecords,
  readJsonl,
  readTranscriptText,
  sessionChildren,
  transcriptName,
} from "./transcripts/index.mjs";

const nf = new Intl.NumberFormat("en-US");
const DISPLAY_LIMIT = 20;
const HEADER_BYTES = 8192;
/** Sessions above this many estimated tokens are marked in the listing. */
export const LONG_SESSION_TOKENS = 1_000_000;
/** Larger sessions are not parsed for the listing; their size is a rough ratio of the file size. */
export const PARSE_LIMIT_BYTES = 256 * 1024 * 1024;
/**
 * Packed tokens per file-size token for sessions too large to parse here:
 * the recall fixture packs 9,125,314 file-size tokens to 3,166,800 (0.35).
 * Only a rough guide; such rows are shown with "~".
 */
const ROUGH_PACK_RATIO = 0.35;
/** Room left for the rules and the diff, which the listing does not know yet. */
const CONTEXT_MARGIN = 0.05;

/**
 * The five CLIs, in the order they are asked about (only those with a parser
 * are asked about or searched). `root` is relative to the home directory.
 * layout: "project" has <root>/<escaped-cwd>/<session>.jsonl, "tree" has
 * session files at any depth, "store" keeps sessions in a database.
 */
export const CLI_SOURCES = [
  { id: "omp", label: "OMP", root: ".omp/agent/sessions", layout: "project" },
  { id: "claude", label: "Claude Code", root: ".claude/projects", layout: "project", aliases: ["claude-code", "claude_code"] },
  { id: "codex", label: "Codex", root: ".codex/sessions", layout: "tree" },
  { id: "opencode", label: "OpenCode", root: ".local/share/opencode", layout: "store" },
  { id: "antigravity", label: "Antigravity", root: ".gemini/antigravity-cli", layout: "store" },
];

/** True when a transcript format module for this CLI is loaded in this build. */
export function hasParser(id) {
  return formats.some((format) => format.name === id);
}

/** The CLIs that have a transcript parser in this build, in the order they are asked about. */
export function supportedSources() {
  return CLI_SOURCES.filter((source) => hasParser(source.id));
}

/**
 * The one line naming the CLIs without a parser, e.g. "OpenCode and
 * Antigravity sessions are not supported yet.", or null when every CLI has one.
 */
export function unsupportedLine() {
  const labels = CLI_SOURCES.filter((source) => !hasParser(source.id)).map((source) => source.label);
  if (labels.length === 0) return null;
  const names = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0];
  return `${names} sessions are not supported yet.`;
}

/**
 * Parse --search <cli,...|all> into a set of CLI ids. Unsupported CLIs are
 * kept in the set (all names every CLI); searchSessions searches only the
 * supported ones and prints unsupportedLine() for the rest.
 */
export function parseSearch(value) {
  const names = String(value)
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) throw new AuditError("--search needs a CLI list or all");
  if (names.includes("all")) return new Set(CLI_SOURCES.map((source) => source.id));
  const ids = new Set();
  for (const name of names) {
    const source = CLI_SOURCES.find((item) => item.id === name || (item.aliases ?? []).includes(name));
    if (!source) {
      throw new AuditError(
        `unknown CLI in --search: ${JSON.stringify(name)}; use ${CLI_SOURCES.map((item) => item.id).join(", ")} or all`,
      );
    }
    ids.add(source.id);
  }
  return ids;
}

/** The session input runAudit takes for a discovered run. */
export function runInput(run) {
  if (run.children.length === 0) return run.lead;
  return { lead: run.lead, children: run.children };
}

/**
 * Ask (or read --search), scan the selected session roots, list the runs and
 * choose one to audit.
 *
 * @returns {Promise<{ entries: object[], selected: object[], inputs: (string|object)[] }>}
 */
export async function searchSessions({
  search = null,
  prompter = null,
  homeDir,
  maxContext = 4_000_000,
  stdout = process.stdout,
  env = process.env,
  now = Date.now,
} = {}) {
  const interactive = prompter !== null;
  const named = search ? parseSearch(search) : interactive ? await askPerCli(prompter) : new Set();
  // Only CLIs with a parser are asked about or searched. The guided start
  // (which used to ask about every CLI) and a --search that names a CLI
  // without one (all names every CLI) say so once, after the listing.
  const noteUnsupported = !search ? interactive : [...named].some((id) => !hasParser(id));
  const requested = new Set([...named].filter((id) => hasParser(id)));

  const entries = supportedSources().map((source) => {
    const root = join(homeDir, source.root);
    const entry = { source, root, searched: requested.has(source.id), supported: true, runs: [], missing: false };
    if (!entry.searched) return entry;
    if (!isDirectory(root)) {
      entry.missing = true;
      return entry;
    }
    if (source.layout === "tree") entry.runs = scanTree(source, root, { maxContext });
    else if (source.layout === "project") entry.runs = scanProjects(source, root, { maxContext });
    return entry;
  });

  printListing(stdout, entries);
  const note = noteUnsupported ? unsupportedLine() : null;
  if (note) stdout.write(`${note}\n`);

  const all = entries.flatMap((entry) => entry.runs).filter((run) => run.supported);
  if (all.length === 0) return { entries, selected: [], inputs: [], reason: "none-found" };

  if (!interactive) {
    // Without a terminal nobody can choose, and the newest session is often
    // the caller's own live one: list what was found, newest first, with the
    // lead file's path, and audit nothing. No transcript is read for a size.
    printPaths(stdout, newestFirst([...all]), { homeDir });
    return { entries, selected: [], inputs: [], reason: "listed" };
  }

  // Pages of 20, largest file first; each page's sizes are estimated with the
  // parsers and the page is then ordered by that estimate.
  const ordered = largestFirst(all, "fileTokens");
  const shown = [];
  const showPage = () => {
    const page = ordered.slice(shown.length, shown.length + DISPLAY_LIMIT);
    estimateRuns(page, { maxContext, stdout, now });
    const sorted = largestFirst(page, "tokens");
    const style = createStyle(stdout, env);
    stdout.write(`${formatRuns(sorted, { maxContext, offset: shown.length, hidden: ordered.length - shown.length - sorted.length, header: shown.length === 0, homeDir, style })}\n`);
    shown.push(...sorted);
  };
  showPage();

  // Asked even when only one session is listed: a session is audited only
  // when its number is typed (no default).
  let selected;
  for (;;) {
    const more = shown.length < ordered.length;
    const extra = more ? ["m", "q"] : ["q"];
    const question = sessionQuestion({ total: ordered.length, shown: shown.length });
    const answer = await askNumber(prompter, question, shown.length, { defaultValue: null, extra });
    if (answer === "q") return { entries, selected: [], inputs: [], reason: "none-chosen" };
    if (answer === "m") {
      showPage();
      continue;
    }
    selected = shown[answer - 1];
    break;
  }
  stdout.write(`Auditing: ${formatDate(selected)}  ${selected.label}  ${safeLine(selected.repository, { homeDir })}\n`);
  return { entries, selected: [selected], inputs: [runInput(selected)] };
}

/**
 * The question under the listing: "57 sessions found, showing the 20
 * largest. Type a number (1-20) to audit that session, m to show the next
 * 20, or q to quit: ". The "m" part is left out when every session is shown.
 */
export function sessionQuestion({ total, shown, pageSize = DISPLAY_LIMIT }) {
  const found = `${nf.format(total)} ${total === 1 ? "session" : "sessions"} found`;
  if (total === 1) return `${found}. Type 1 to audit it, or q to quit: `;
  const remaining = total - shown;
  const showing = remaining > 0 ? `, showing the ${nf.format(shown)} largest` : shown > pageSize ? `, showing all ${nf.format(shown)}` : "";
  const next = remaining > 0 ? `, m to show the next ${nf.format(Math.min(pageSize, remaining))}` : "";
  return `${found}${showing}. Type a number (1-${nf.format(shown)}) to audit that session${next}, or q to quit: `;
}

/** Largest first by `field`; ties newest first, then by path, so the order is stable. */
export function largestFirst(runs, field = "tokens") {
  return [...runs].sort((a, b) => b[field] - a[field] || b.mtimeMs - a.mtimeMs || compareText(a.lead, b.lead));
}

/**
 * Estimate the request size of each run with the transcript parsers: the
 * events as they would be packed, plus the prompt, without rules or diff.
 * Sets run.tokens, run.estimated ("parsed" or "rough"), run.fit
 * ("fits" | "may not fit" | "over"), run.fits, run.long and run.clues (the
 * commit hashes and time span used later to work out base and head).
 */
export function estimateRuns(runs, { maxContext = 4_000_000, stdout = null, now = Date.now } = {}) {
  const started = now();
  const live = Boolean(stdout?.isTTY) && process.env.TERM !== "dumb";
  let shownProgress = false;
  runs.forEach((run, index) => {
    if (run.estimated) return;
    estimateRun(run, { maxContext });
    if (stdout && now() - started > 1000 && index < runs.length - 1) {
      if (live) stdout.write(`\r\x1b[2K  Estimating session sizes: ${index + 1} of ${runs.length}`);
      else if (!shownProgress) stdout.write(`  Estimating session sizes (${runs.length} sessions)…\n`);
      shownProgress = true;
    }
  });
  if (live && shownProgress) stdout.write("\r\x1b[2K");
  return runs;
}

/**
 * The lead session of a run on its own, sized from the lead file alone (its
 * bytes too, so a rough size never counts the subagent files), as
 * --lead-only would send it.
 */
export function leadOnlyRun(run, { maxContext = 4_000_000 } = {}) {
  let bytes = 0;
  try {
    bytes = statSync(run.lead).size;
  } catch {
    // An unreadable lead gets a rough size of 0; the audit reports the error.
  }
  const fileTokens = estimateTokens(bytes);
  return estimateRun(
    { ...run, children: [], bytes, fileTokens, tokens: fileTokens, estimated: null, clues: undefined, transcriptTokens: undefined },
    { maxContext },
  );
}

export function estimateRun(run, { maxContext = 4_000_000 } = {}) {
  const limit = maxContext - OUTPUT_RESERVE;
  if (run.bytes <= PARSE_LIMIT_BYTES) {
    try {
      const parsed = [];
      for (const [index, file] of [run.lead, ...run.children.map((child) => child.path)].entries()) {
        const records = readJsonl(file);
        if (!detectFormat(file, records)) {
          if (index === 0) throw new Error("unrecognized lead transcript");
          continue; // a storage file in a child folder, skipped by the audit too
        }
        parsed.push({ path: file, source: index === 0 ? "lead" : `subagent:${index}`, records });
      }
      const { events } = buildEvents(parsed);
      run.tokens = packRequest({ rules: [], events }).estimate;
      // The events alone, as runAudit compares them with each comparison cut
      // (before redaction, so close to, not exactly, its figure).
      run.transcriptTokens = estimateTokens(events.reduce((bytes, event) => bytes + Buffer.byteLength(event.text ?? "", "utf8"), 0));
      run.estimated = "parsed";
      run.fit = run.tokens > limit ? "over" : run.tokens > limit - maxContext * CONTEXT_MARGIN ? "may not fit" : "fits";
      run.clues = sessionClues(events);
    } catch {
      run.estimated = null;
    }
  }
  if (!run.estimated) {
    run.tokens = Math.round(run.fileTokens * ROUGH_PACK_RATIO);
    run.estimated = "rough";
    // The file size is an upper bound: below the limit it surely fits.
    run.fit = run.fileTokens <= limit ? "fits" : "may not fit";
  }
  run.fits = run.fit === "fits";
  run.long = run.tokens > LONG_SESSION_TOKENS;
  return run;
}

async function askPerCli(prompter) {
  const requested = new Set();
  for (const source of supportedSources()) {
    const yes = await askYesNo(prompter, `Search ${source.label} sessions (~/${source.root})?`, {
      defaultAnswer: false,
    });
    if (yes) requested.add(source.id);
  }
  return requested;
}

function scanProjects(source, root, context) {
  const runs = [];
  for (const projectDir of subdirectories(root)) {
    for (const lead of jsonlFiles(projectDir)) {
      const children = childFiles(lead);
      const run = makeRun(source, { lead, children, fallbackRepository: projectBasename(projectDir) }, context);
      if (run) runs.push(run);
    }
  }
  return pruneChildren(newestFirst(runs));
}

function scanTree(source, root, context) {
  // Codex can put a parent and its child rollout in different day
  // directories, so link over the whole tree, not one directory.
  const entries = [];
  for (const dir of new Set(jsonlFiles(root, { recursive: true }).map((file) => dirname(file)))) {
    entries.push(...headerEntries(dir));
  }
  const childrenOf = new Map();
  for (const entry of entries) {
    const parent = entry.meta.parentThreadId;
    if (!parent) continue;
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(entry);
  }
  const descendants = (entry) => {
    const out = [];
    const queue = entry.meta.sessionId ? [entry.meta.sessionId] : [];
    const seen = new Set(queue);
    while (queue.length > 0) {
      for (const child of childrenOf.get(queue.shift()) ?? []) {
        if (seen.has(child.meta.sessionId)) continue;
        seen.add(child.meta.sessionId);
        out.push({ path: child.path, name: transcriptName(child.path) });
        queue.push(child.meta.sessionId);
      }
    }
    return out;
  };
  const runs = entries
    .map((entry) => makeRun(source, { lead: entry.path, children: descendants(entry) }, context))
    .filter(Boolean);
  return pruneChildren(newestFirst(runs));
}

// A rollout that is another run's child is part of that run, not a run of its
// own; an orphan (no parent in the listing) stays a root.
function pruneChildren(runs) {
  const childPaths = new Set(runs.flatMap((run) => run.children.map((child) => child.path)));
  return runs.filter((run) => !childPaths.has(run.lead));
}

function makeRun(source, { lead, children = [], fallbackRepository = "unknown" }, { maxContext }) {
  let info;
  try {
    info = statSync(lead);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const childBytes = children.reduce((sum, child) => {
    try {
      return sum + statSync(child.path).size;
    } catch {
      return sum;
    }
  }, 0);
  const bytes = info.size + childBytes;
  const cwd = cwdFromFile(lead);
  const fileTokens = estimateTokens(bytes);
  return {
    cli: source.id,
    label: source.label,
    supported: hasParser(source.id),
    lead,
    children,
    repository: cwd ? basename(cwd.replace(/\\/g, "/")) : fallbackRepository,
    // Used only to find the repository on this machine, never listed.
    cwd: cwd ?? null,
    mtimeMs: info.mtimeMs,
    bytes,
    // From the file size until estimateRuns parses the run.
    fileTokens,
    tokens: fileTokens,
    estimated: null,
    fit: fileTokens + OUTPUT_RESERVE <= maxContext ? "fits" : "may not fit",
    fits: fileTokens + OUTPUT_RESERVE <= maxContext,
    long: false,
  };
}

// A run's subagent files, linked by the same rules as directory discovery
// (OMP's <sessionId>/, Codex's parent_thread_id, Claude's subagents/).
const discoveryCache = new Map();

function childFiles(lead) {
  try {
    return sessionChildren(lead, discoveryCache);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// Escaped-cwd folder names replace "/" with "-", so only the last segment is
// reliable; it is a fallback for sessions whose header has no cwd.
function projectBasename(dir) {
  const name = basename(dir).replace(/^-+/, "");
  const parts = name.split("-").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : name || "unknown";
}

// The cwd in the session header. Current files open with records that carry
// no cwd (Claude Code's `mode`, `permission-mode`, `session-owner`, OMP's
// `title`), so read records from the start until one has it, within
// CWD_HEADER_RECORDS records and CWD_HEADER_BYTES bytes. A first conversation
// record longer than that is cut; then the cwd field is looked for in the
// raw text of its first HEADER_BYTES * 8 bytes.
const CWD_HEADER_RECORDS = 64;
const CWD_HEADER_BYTES = 2 * 1024 * 1024;

function cwdFromFile(file) {
  let found = null;
  try {
    readHeaderRecords(file, {
      maxRecords: CWD_HEADER_RECORDS,
      maxBytes: CWD_HEADER_BYTES,
      until: (records) => Boolean((found = findCwd(records.at(-1)))),
    });
  } catch {
    return null;
  }
  return found ?? cwdFromRawText(file);
}

function cwdFromRawText(file) {
  let text = "";
  try {
    if (/\.zst$/i.test(file)) {
      text = readTranscriptText(file).slice(0, HEADER_BYTES * 8);
    } else {
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(HEADER_BYTES * 8);
        const read = readSync(fd, buffer, 0, buffer.length, 0);
        text = buffer.subarray(0, read).toString("utf8");
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return null;
  }
  const match = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
  if (!match) return null;
  try {
    const cwd = JSON.parse(match[1]);
    return typeof cwd === "string" && cwd ? cwd : null;
  } catch {
    return null;
  }
}

function findCwd(value) {
  if (!value || typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value)) {
    if (key === "cwd" && typeof item === "string" && item) return item;
    const found = findCwd(item);
    if (found) return found;
  }
  return null;
}

function printListing(stdout, entries) {
  stdout.write("Session runs\n");
  for (const entry of entries) {
    stdout.write(`${entry.source.label}\n`);
    if (!entry.searched) {
      stdout.write("  not searched\n");
      continue;
    }
    if (entry.missing) {
      stdout.write(`  no sessions folder at ~/${entry.source.root}\n`);
      continue;
    }
    if (entry.runs.length === 0) {
      stdout.write("  no session files found\n");
      continue;
    }
    stdout.write(`  ${nf.format(entry.runs.length)} session(s)\n`);
  }
}

/**
 * A numbered table of sessions under a header row: date, CLI, repository
 * (display name), size (estimated tokens of one request), whether it fits
 * the limit, and a mark for sessions over 1M tokens, whose size is coloured
 * when `style` has colour. The footnotes are dimmed. `offset` continues the
 * numbering on later pages; `header` (the first page) adds the note on the
 * size column.
 */
export function formatRuns(runs, { maxContext = 4_000_000, hidden = 0, offset = 0, header = true, homeDir, style = createStyle(null, {}) } = {}) {
  const lines = [];
  const limit = maxContext % 1_000_000 === 0 ? `${maxContext / 1_000_000}M` : nf.format(maxContext);
  lines.push("");
  lines.push(style.bold(`  ${"#".padStart(3)}  ${"date".padEnd(10)}  ${"CLI".padEnd(11)}  ${"repository".padEnd(24)}  ${"size".padStart(11)}  fits the ${limit} limit?`));
  runs.forEach((run, index) => {
    const size = `${run.estimated === "rough" ? "~" : ""}${shortTokens(run.tokens)}`;
    const tokens = `${size}${run.long ? " *" : "  "}`;
    // Pad first, then colour, so the escape codes do not shift the columns.
    const padded = tokens.padStart(11);
    const sizeCell = run.long ? `${padded.slice(0, padded.length - tokens.length)}${style.yellow(tokens)}` : padded;
    lines.push(
      `  ${`${offset + index + 1}.`.padStart(3)}  ${formatDate(run)}  ${clip(safeLine(run.label, { homeDir }), 11).padEnd(11)}  ${clip(safeLine(run.repository, { homeDir }), 24).padEnd(24)}  ${sizeCell}  ${run.fit ?? (run.fits ? "fits" : "may not fit")}`,
    );
  });
  if (hidden > 0) lines.push(`  … ${nf.format(hidden)} smaller session(s) not shown yet`);
  // Only the footnotes that apply to the rows on this page; the general one
  // about the size column goes with the first page.
  const notes = [];
  if (runs.some((run) => run.long)) notes.push("  * over 1M tokens: a long session, where reading all of it at once matters");
  if (header) notes.push("  size: estimated tokens of one request, from the transcript before rules and the diff are added.");
  if (runs.some((run) => (run.fit ?? (run.fits ? "fits" : "may not fit")) === "may not fit")) {
    notes.push("  may not fit: close to the limit (or too large to estimate here); the exact figure is shown");
    notes.push("  before anything is sent.");
  }
  if (runs.some((run) => run.estimated === "rough")) notes.push("  ~: a rough estimate from the file size.");
  lines.push(...notes.map((note) => style.dim(note)));
  lines.push("");
  return lines.join("\n");
}

function clip(text, width) {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

// One line per session for a caller without a terminal: date, CLI,
// repository, lead file path (home shown as ~) and how many subagent files it
// has, then how to audit one.
function printPaths(stdout, runs, { homeDir }) {
  stdout.write(`\nSessions found, newest first:\n`);
  for (const run of runs) {
    const children = run.children.length ? `  (+${nf.format(run.children.length)} subagent file${run.children.length === 1 ? "" : "s"})` : "";
    stdout.write(`  ${formatDate(run)}  ${run.label}  ${safeLine(run.repository, { homeDir })}  ${safeLine(tildePath(run.lead, homeDir), { homeDir })}${children}\n`);
    // Where the subagent files are, so they can be named too.
    for (const dir of [...new Set(run.children.map((child) => dirname(child.path)))].sort()) {
      stdout.write(`      subagent files in ${safeLine(tildePath(dir, homeDir), { homeDir })}/\n`);
    }
  }
  stdout.write(
    "\nNothing audited: without a terminal a session is never picked for you. To audit one, name its files " +
      "(the lead file, then any subagent files), for example:\n" +
      "  agent-session-audit <lead file> [subagent files...] --repo <path> --base <rev> --head <rev> --dry-run\n" +
      "then the same command with --yes in place of --dry-run to send it.\n",
  );
}

function tildePath(file, homeDir) {
  let home = String(homeDir ?? "");
  // A loop, not /[/\\]+$/, which is quadratic on a long run of slashes.
  while (home.endsWith("/") || home.endsWith("\\")) home = home.slice(0, -1);
  return home && (file === home || file.startsWith(`${home}/`) || file.startsWith(`${home}\\`)) ? `~${file.slice(home.length)}` : file;
}

function newestFirst(runs) {
  return runs.sort((a, b) => b.mtimeMs - a.mtimeMs || compareText(a.lead, b.lead));
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatDate(run) {
  return new Date(run.mtimeMs).toISOString().slice(0, 10);
}

function subdirectories(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function jsonlFiles(dir, { recursive = false } = {}) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // An absent optional directory is empty; an unreadable one is a failure,
    // not an empty subagent list.
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && recursive) files.push(...jsonlFiles(path, { recursive }));
    else if (entry.isFile() && /\.jsonl(\.zst)?$/i.test(entry.name)) files.push(path);
  }
  return files;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
