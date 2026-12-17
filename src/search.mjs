// Local session search across the documented session roots of the five CLIs.
//
// Only file layout and file metadata are read for the listing: sizes, dates
// and the cwd recorded in a session header (shown as a repository basename,
// never a full local path, and never transcript content).

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AuditError } from "./errors.mjs";
import { askYesNo } from "./interactive.mjs";
import { OUTPUT_RESERVE } from "./subq.mjs";
import { estimateTokens } from "./tokens.mjs";
import { formats, headerEntries, readTranscriptText, sessionChildren, transcriptName } from "./transcripts/index.mjs";

const nf = new Intl.NumberFormat("en-US");
const DISPLAY_LIMIT = 20;
const HEADER_BYTES = 8192;

/**
 * The five CLIs, in the order they are asked about. `root` is relative to the
 * home directory. layout: "project" has <root>/<escaped-cwd>/<session>.jsonl,
 * "tree" has session files at any depth, "store" keeps sessions in a database.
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

/** Parse --search <cli,...|all> into a set of CLI ids. */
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
} = {}) {
  const interactive = prompter !== null;
  const requested = search ? parseSearch(search) : interactive ? await askPerCli(prompter) : new Set();

  const entries = CLI_SOURCES.map((source) => {
    const root = join(homeDir, source.root);
    const entry = { source, root, searched: requested.has(source.id), supported: hasParser(source.id), runs: [], missing: false };
    if (!entry.searched) return entry;
    if (!isDirectory(root)) {
      entry.missing = true;
      return entry;
    }
    if (source.layout === "tree") entry.runs = scanTree(source, root, { maxContext });
    else if (source.layout === "project") entry.runs = scanProjects(source, root, { maxContext });
    return entry;
  });

  printListing(stdout, entries, { maxContext });

  const selectable = entries
    .flatMap((entry) => entry.runs)
    .filter((run) => run.supported)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || compareText(a.lead, b.lead));
  if (selectable.length === 0) return { entries, selected: [], inputs: [] };

  let selected = selectable[0];
  if (interactive && selectable.length > 1) {
    stdout.write("Select a run to audit:\n");
    selectable.forEach((run, index) => {
      stdout.write(`  ${index + 1}. ${formatDate(run)}  ${run.label.padEnd(12)} ${run.repository}\n`);
    });
    const answer = (await prompter.ask(`Audit which run? 1-${selectable.length}, or none [1] `)).trim().toLowerCase();
    if (answer === "none" || answer === "n") return { entries, selected: [], inputs: [] };
    const index = answer === "" ? 0 : Number(answer) - 1;
    if (Number.isInteger(index) && index >= 0 && index < selectable.length) selected = selectable[index];
  }
  stdout.write(`Auditing: ${formatDate(selected)}  ${selected.label}  ${selected.repository}\n`);
  return { entries, selected: [selected], inputs: [runInput(selected)] };
}

async function askPerCli(prompter) {
  const requested = new Set();
  for (const source of CLI_SOURCES) {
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
  const tokens = estimateTokens(bytes);
  return {
    cli: source.id,
    label: source.label,
    supported: hasParser(source.id),
    lead,
    children,
    repository: cwd ? basename(cwd.replace(/\\/g, "/")) : fallbackRepository,
    mtimeMs: info.mtimeMs,
    bytes,
    tokens,
    fits: tokens + OUTPUT_RESERVE <= maxContext,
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

// The cwd in the session header, read from the first few KiB only.
function cwdFromFile(file) {
  let text = "";
  try {
    if (/\.zst$/i.test(file)) {
      text = readTranscriptText(file).slice(0, HEADER_BYTES * 4);
    } else {
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(HEADER_BYTES);
        const read = readSync(fd, buffer, 0, buffer.length, 0);
        text = buffer.subarray(0, read).toString("utf8");
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return null;
  }
  {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // the last line may be cut at the read limit
      }
      const cwd = findCwd(record);
      if (cwd) return cwd;
    }
  }
  return null;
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

function printListing(stdout, entries, { maxContext }) {
  stdout.write("Session runs\n");
  for (const entry of entries) {
    stdout.write(`${entry.source.label} (${entry.supported ? "supported" : "not yet supported"})\n`);
    if (!entry.searched) {
      stdout.write("  not searched\n");
    continue;
    }
    if (entry.missing) {
      stdout.write(`  no sessions folder at ~/${entry.source.root}\n`);
      continue;
    }
    if (entry.source.layout === "store") {
      stdout.write(`  no transcript files under ~/${entry.source.root} (sessions are stored in a database)\n`);
      continue;
    }
    if (entry.runs.length === 0) {
      stdout.write("  no session files found\n");
      continue;
    }
    stdout.write(`  ${"date".padEnd(10)}  ${"repository".padEnd(24)} ${"size".padStart(9)}  ${nf.format(maxContext)} limit\n`);
    for (const run of entry.runs.slice(0, DISPLAY_LIMIT)) {
      stdout.write(
        `  ${formatDate(run)}  ${run.repository.padEnd(24)} ${formatBytes(run.bytes).padStart(9)}  ${run.fits ? "fits" : "over"}\n`,
      );
    }
    if (entry.runs.length > DISPLAY_LIMIT) stdout.write(`  … ${entry.runs.length - DISPLAY_LIMIT} more\n`);
  }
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

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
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
