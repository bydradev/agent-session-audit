// Transcript formats and session-file discovery. A format module exports
// { name, label, detect(filePath, records), parseRecord(record, context),
//   droppedForRecord(record), metadata(records) }.

import { closeSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import * as zlib from "node:zlib";
import * as claude from "./claude.mjs";
import * as codex from "./codex.mjs";
import * as omp from "./omp.mjs";

export const formats = [omp, claude, codex];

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
 * Read a JSONL file into records plus `bytes`, the UTF-8 size of its text
 * (decompressed for a .zst rollout): the total the session byte accounting
 * starts from.
 */
export function readTranscript(filePath) {
  const text = readTranscriptText(filePath);
  return { records: parseJsonl(text, filePath), bytes: Buffer.byteLength(text, "utf8") };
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

  const entries = direct.map((path) => {
    const records = readJsonl(path);
    const format = detectFormat(path, records);
    return { path, records, format, meta: format?.metadata?.(records) ?? {}, mtimeMs: statSync(path).mtimeMs };
  });

  // Claude Code keeps a project's sessions together: <session-id>.jsonl for
  // the lead and <session-id>/subagents/*.jsonl (or sidechain files) for its
  // subagents.
  const claudeFiles = entries.filter((entry) => entry.format?.name === "claude");
  if (claudeFiles.length > 0) {
    return discoverClaudeFiles(
      inputPath,
      claudeFiles.map(({ path, records }) => ({ path, records })),
    );
  }

  if (entries.length === 0) throw new Error(`No session file found in ${inputPath}`);
  // Every format's own metadata decides what a lead is (an OMP file has a
  // parentSession path, a Codex rollout a parent thread id).
  const leads = entries.filter((entry) => !entry.meta.parentSession && !entry.meta.parentThreadId);
  // A rollout whose parent is not in this directory is still a usable lead.
  const pool = leads.length > 0 ? leads : entries;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || comparePaths(b.path, a.path));
  const chosen = pool[0];

  return { lead: chosen.path, children: findChildren(inputPath, chosen, entries) };
}

/**
 * Children of one lead: the <sessionId>/ directory (guarded) plus any format
 * link such as Codex's parent_thread_id.
 */
export function findChildren(inputPath, chosen, entries) {
  // OMP keeps children in a directory named after the session id or, in
  // current versions, after the lead file without .jsonl
  // (<timestamp>_<id>/ beside <timestamp>_<id>.jsonl).
  // An id from the file content must be safe, or the run stops. A name taken
  // from the file name ("my run_abc.jsonl") that is not a safe path segment
  // is simply not a child directory to look in.
  const fromName = [sessionIdFromPath(chosen.path), chosen.format?.name === "omp" ? transcriptName(chosen.path) : null].filter(
    (id) => id && isSafeSessionId(id),
  );
  const sessionIds = [...new Set([chosen.meta.sessionId, ...fromName].filter(Boolean))];
  for (const id of sessionIds) {
    if (!isSafeSessionId(id)) {
      throw new Error(`Unsafe session id in ${chosen.path}`);
    }
    const dir = join(inputPath, id);
    if (isDirectory(dir) && !containsPath(inputPath, dir)) {
      throw new Error(`Session directory ${dir} escapes ${inputPath}`);
    }
  }
  const childDirs = sessionIds.map((id) => join(inputPath, id)).filter(isDirectory);

  const children = new Map();
  for (const childDir of childDirs) {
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

  return [...children]
    .map(([path, name]) => ({ path, name }))
    .sort((a, b) => comparePaths(a.path, b.path));
}

/**
 * Children of a lead file, using the same rules as directory discovery.
 * `cache` (a Map) keeps one parsed entry list per directory across calls.
 */
export function sessionChildren(filePath, cache = new Map()) {
  const dir = dirname(filePath);
  if (!cache.has(dir)) cache.set(dir, headerEntries(dir));
  const entries = cache.get(dir);
  const chosen = entries.find((entry) => entry.path === filePath);
  if (!chosen || !chosen.format) return [];
  return findChildren(dir, chosen, entries);
}

/** One metadata-only entry per transcript file in a directory. */
export function headerEntries(dir) {
  // Listing reads only the start of each file (see readHeaderRecords): enough
  // for the format, the session id or thread id, and one malformed sibling
  // does not break the listing.
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && TRANSCRIPT_NAME.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .map((path) => {
      try {
        const records = readHeaderRecords(path, { until: (read) => detectFormat(path, read) !== null });
        const format = detectFormat(path, records);
        return { path, format, meta: format?.metadata?.(records) ?? {}, mtimeMs: statSync(path).mtimeMs };
      } catch {
        return { path, format: null, meta: {}, mtimeMs: statSync(path).mtimeMs };
      }
    });
}

/**
 * Claude Code's project layout: the lead is the newest non-sidechain direct
 * file, and its children are the JSONL under its <sessionId>/ directory plus
 * any direct sidechain file linked by sessionId or parentUuid.
 */
function discoverClaudeFiles(root, files) {
  const entries = files.map(({ path, records }) => {
    // Older transcripts keep sidechain records in the lead file, so a file is
    // a sidechain only when every conversation record in it is one.
    const conversation = records.filter((record) => record?.type === "user" || record?.type === "assistant");
    return {
    path,
    meta: claude.metadata(records),
    mtimeMs: statSync(path).mtimeMs,
    sidechain: conversation.length > 0 && conversation.every((record) => record.isSidechain === true),
    uuids: new Set(
      records.map((record) => record?.uuid).filter((uuid) => typeof uuid === "string"),
    ),
    parentUuids: records
      .map((record) => record?.parentUuid)
      .filter((uuid) => typeof uuid === "string"),
    };
  });

  const leads = entries.filter((entry) => !entry.sidechain);
  const pool = leads.length > 0 ? leads : entries;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || comparePaths(b.path, a.path));
  const chosen = pool[0];
  const sessionId = chosen.meta.sessionId ?? sessionIdFromPath(chosen.path);

  const children = new Map();
  // sessionId comes from file content, so treat it as untrusted: one path
  // segment, and the directory must stay inside the project root.
  const safeSessionId = isSafeSessionId(sessionId) ? sessionId : undefined;
  const sessionDir = safeSessionId === undefined ? undefined : join(root, safeSessionId);
  if (sessionDir && isDirectory(sessionDir)) {
    if (!containsPath(root, sessionDir)) {
      throw new Error(`Session directory ${sessionDir} escapes ${root}`);
    }
    for (const path of listJsonlFiles(sessionDir)) {
      children.set(path, basename(path, extname(path)));
    }
  }
  for (const entry of entries) {
    if (entry.path === chosen.path) continue;
    const sameSession = safeSessionId !== undefined && entry.meta.sessionId === safeSessionId;
    const childOfLead = entry.parentUuids.some((uuid) => chosen.uuids.has(uuid));
    if (entry.sidechain && (sameSession || childOfLead)) {
      children.set(entry.path, basename(entry.path, extname(entry.path)));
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

/** How far readHeaderRecords reads: records and bytes from the start. */
export const HEADER_MAX_RECORDS = 256;
export const HEADER_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The first records of a JSONL file, read from the start until `until(records)`
 * returns true, or HEADER_MAX_RECORDS records or HEADER_MAX_BYTES bytes have
 * been read. Session files no longer start with the record that identifies
 * them (Claude Code opens with `mode`, `permission-mode`, `session-owner` and
 * `atis-latch` records, OMP with a `title` record), so the format and the
 * session id come from whichever early record carries them. A line cut at the
 * byte limit, or a malformed line, ends the read with the records before it.
 */
export function readHeaderRecords(filePath, { until = () => false, maxRecords = HEADER_MAX_RECORDS, maxBytes = HEADER_MAX_BYTES } = {}) {
  const records = [];
  const take = (line) => {
    if (line.trim() === "") return true;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return false;
    }
    records.push(record);
    return !until(records) && records.length < maxRecords;
  };
  if (/\.zst$/i.test(filePath)) {
    const text = readTranscriptText(filePath);
    const lines = text.slice(0, maxBytes).split(/\r?\n/);
    // Drop the last line only when the text was cut at the limit (it may be
    // partial) or when it is the empty tail after a final newline: a last
    // record without a newline is still a record.
    if (text.length > maxBytes || lines.at(-1) === "") lines.pop();
    if (lines.length && lines[0].charCodeAt(0) === 0xfeff) lines[0] = lines[0].slice(1);
    for (const line of lines) if (!take(line)) break;
    return records;
  }
  const fd = openSync(filePath, "r");
  try {
    let pending = Buffer.alloc(0);
    let offset = 0;
    let first = true;
    while (offset < maxBytes) {
      const buffer = Buffer.alloc(Math.min(65_536, maxBytes - offset));
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      if (read === 0) {
        // The last line may have no newline.
        if (pending.length) take(pending.toString("utf8"));
        return records;
      }
      offset += read;
      pending = Buffer.concat([pending, buffer.subarray(0, read)]);
      let newline;
      while ((newline = pending.indexOf(0x0a)) !== -1) {
        let line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        if (first && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
        first = false;
        if (!take(line)) return records;
      }
    }
    return records; // a line still pending at the byte limit is cut: left out
  } finally {
    closeSync(fd);
  }
}

export function transcriptName(path) {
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
export function isSafeSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

export function containsPath(parent, child) {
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
