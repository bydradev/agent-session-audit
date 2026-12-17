// Transcript formats and session-file discovery. A format module exports
// { name, detect(filePath, records), parseRecord(record, context),
//   droppedForRecord(record), metadata(records) }.

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, sep } from "node:path";
import * as zlib from "node:zlib";
import * as codex from "./codex.mjs";
import * as omp from "./omp.mjs";

export const formats = [omp, codex];

/** First registered format that accepts the file, or null. */
export function detectFormat(filePath, records) {
  for (const format of formats) {
    if (format.detect(filePath, records)) return format;
  }
  return null;
}

/**
 * Read a transcript file as UTF-8 text. A .zst rollout is decompressed with
 * node:zlib's zstd support when the running Node has it (22.15.0+); when it
 * does not, the error names the Node version needed instead of failing deep
 * in the zlib call. No dependency is involved.
 */
export function readTranscriptText(filePath) {
  const buffer = readFileSync(filePath);
  if (!/\.zst$/i.test(filePath)) return buffer.toString("utf8");
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error(
      `Cannot read ${filePath}: it is zstd-compressed and this Node.js ${process.version} has no zstd support in node:zlib. Use Node.js 22.15.0 or newer (24.x is fine), or decompress the rollout first.`,
    );
  }
  return zlib.zstdDecompressSync(buffer).toString("utf8");
}

/**
 * Read a JSONL file into records. Blank lines are skipped; a malformed line
 * throws an Error naming the file and its line number. .jsonl.zst rollouts
 * are decompressed first when the running Node supports zstd.
 */
export function readJsonl(filePath) {
  return parseJsonl(readTranscriptText(filePath), filePath);
}

/**
 * Parse one transcript file:
 * { format, events, records, metadata, bytes }, where `bytes` is the input
 * file size in UTF-8 bytes and `format` is the detected format module.
 */
export function parseTranscriptFile(filePath, { source = "lead" } = {}) {
  const text = readTranscriptText(filePath);
  const records = parseJsonl(text, filePath);
  const format = detectFormat(filePath, records);
  if (!format) {
    const error = new Error(`Unrecognized transcript format: ${filePath}`);
    error.code = "UNRECOGNIZED_TRANSCRIPT";
    throw error;
  }
  const events = [];
  records.forEach((record, recordIndex) => {
    events.push(...format.parseRecord(record, { file: filePath, source, recordIndex }));
  });
  return {
    format,
    events,
    records,
    metadata: format.metadata(records),
    // The input file's size, compressed or not, as documented.
    bytes: statSync(filePath).size,
  };
}

/**
 * Resolve an input path to { lead, children: [{ path, name }] }.
 *
 * A file is the lead on its own. For a directory, the lead is the direct
 * .jsonl without a parentSession (the newest if several) and the children are
 * every .jsonl below its <sessionId>/ directory, sorted by path.
 */
export function discoverSessionFiles(inputPath) {
  let info;
  try {
    info = statSync(inputPath);
  } catch {
    throw new Error(`No session file found at ${inputPath}`);
  }
  if (info.isFile()) return { lead: inputPath, children: [] };
  if (!info.isDirectory()) throw new Error(`No session file found at ${inputPath}`);

  const direct = readdirSync(inputPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && TRANSCRIPT_NAME.test(entry.name))
    .map((entry) => join(inputPath, entry.name));

  // Every format's own metadata decides what a lead is (an OMP file has a
  // parentSession path, a Codex rollout a parent thread id).
  const entries = direct.map((path) => {
    const records = readJsonl(path);
    const format = detectFormat(path, records);
    return { path, format, meta: format?.metadata?.(records) ?? {}, mtimeMs: statSync(path).mtimeMs };
  });
  if (entries.length === 0) throw new Error(`No session file found in ${inputPath}`);
  // A rollout whose parent is not in this directory is still a usable lead.
  const leads = entries.filter((entry) => !entry.meta.parentSession && !entry.meta.parentThreadId);
  const pool = leads.length > 0 ? leads : entries;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || comparePaths(b.path, a.path));
  const chosen = pool[0];

  const sessionIds = [chosen.meta.sessionId, sessionIdFromPath(chosen.path)].filter(Boolean);
  for (const id of sessionIds) {
    if (!isSafeSessionId(id)) {
      throw new Error(`Unsafe session id in ${chosen.path}`);
    }
    const dir = join(inputPath, id);
    if (isDirectory(dir) && !containsPath(inputPath, dir)) {
      throw new Error(`Session directory ${dir} escapes ${inputPath}`);
    }
  }
  const childDir = sessionIds.map((id) => join(inputPath, id)).find(isDirectory);

  const children = new Map();
  if (childDir) {
    for (const path of listJsonlFiles(childDir)) children.set(path, transcriptName(path));
  }
  // Codex links subagent rollouts through session_meta.parent_thread_id.
  if (chosen.format?.name === "codex" && chosen.meta.sessionId) {
    const linked = new Set([chosen.meta.sessionId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const entry of entries) {
        if (entry.path === chosen.path || linked.has(entry.meta.sessionId)) continue;
        if (entry.meta.parentThreadId && linked.has(entry.meta.parentThreadId)) {
          linked.add(entry.meta.sessionId);
          children.set(entry.path, transcriptName(entry.path));
          grew = true;
        }
      }
    }
  }

  return {
    lead: chosen.path,
    children: [...children]
      .map(([path, name]) => ({ path, name }))
      .sort((a, b) => comparePaths(a.path, b.path)),
  };
}

function parseJsonl(text, filePath) {
  const records = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];
    if (index === 0 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Never include the parser's message: it quotes the offending line, which
      // may hold a secret, and this error is printed before redaction.
      throw new Error(`Malformed JSONL in ${filePath} at line ${index + 1}`);
    }
  }
  return records;
}

const TRANSCRIPT_NAME = /\.jsonl(\.zst)?$/i;

function transcriptName(path) {
  return basename(path).replace(/\.jsonl(\.zst)?$/i, "");
}

function listJsonlFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listJsonlFiles(path));
    else if (entry.isFile() && TRANSCRIPT_NAME.test(entry.name)) files.push(path);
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

// <timestamp>_<id>.jsonl
// A session id is one path segment taken from file content, so it must not be
// able to point outside the project directory.
function isSafeSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

function containsPath(parent, child) {
  const root = realpathSync(parent);
  const target = realpathSync(child);
  return target === root || target.startsWith(root + sep);
}

function sessionIdFromPath(path) {
  const base = basename(path, extname(path));
  const separator = base.indexOf("_");
  return separator === -1 ? base : base.slice(separator + 1);
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
