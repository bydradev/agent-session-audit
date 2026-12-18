// Numbered event stream: ids, identical-output references and size stats.

import { detectFormat } from "./transcripts/index.mjs";

// Small fixed cost of one event beyond its text (role, kind, file, index, ...).
export const EVENT_OVERHEAD_BYTES = 64;

// Minimum size before a repeated tool output is worth referencing.
export const MIN_REFERENCE_BYTES = 200;

// Also matches media-type parameters and wrapped bodies: a base64 run of 12+
// characters, then only continuation lines that are themselves long base64.
const BASE64_DATA = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[^,;\s]*)*;base64,[A-Za-z0-9+/=]{12,}(?:\s+[A-Za-z0-9+/=]{20,})*/g;
const BASE64_MARKER = "[base64 data dropped]";
const MARKER_BYTES = Buffer.byteLength(BASE64_MARKER, "utf8");

/** Give events ids E000001... (six digits, wider when the count needs it). */
export function numberEvents(rawEvents, start = 0) {
  const width = Math.max(6, String(start + rawEvents.length).length);
  return rawEvents.map((event, index) => ({
    ...event,
    id: `E${String(start + index + 1).padStart(width, "0")}`,
  }));
}

/**
 * Replace tool results byte-identical to an earlier one with
 * `[output identical to E000045]` and set `ref`. Only non-empty outputs of at
 * least MIN_REFERENCE_BYTES are referenced.
 */
export function dedupeOutputs(events) {
  const firstByText = new Map();
  let references = 0;
  let savedBytes = 0;

  const deduped = events.map((event) => {
    const isOutput = event.kind === "tool_result" || event.role === "tool";
    if (!isOutput || typeof event.text !== "string" || event.text === "") {
      return event;
    }
    const bytes = Buffer.byteLength(event.text, "utf8");
    if (bytes < MIN_REFERENCE_BYTES) return event;

    const first = firstByText.get(event.text);
    if (first === undefined) {
      firstByText.set(event.text, event.id);
      return event;
    }
    references += 1;
    savedBytes += bytes;
    return { ...event, text: `[output identical to ${first}]`, ref: first };
  });

  return { events: deduped, references, savedBytes };
}

/**
 * Parse and number every file in order, dedupe repeated outputs and collect
 * size stats. `files` is [{ path, source, records }], lead first.
 */
export function buildEvents(files = []) {
  const rawEvents = [];
  const dropped = { metadata: 0, reasoning: 0, binary: 0, toolDetails: 0, providerCopy: 0 };
  let records = 0;
  let inputBytes = 0;
  let totalBytes = 0;

  for (const file of files) {
    const format = detectFormat(file.path, file.records);
    if (!format) throw new Error(`Unrecognized transcript format: ${file.path}`);

    let fileRecordBytes = 0;
    file.records.forEach((record, recordIndex) => {
      records += 1;
      const recordBytes = jsonBytes(record);
      inputBytes += recordBytes;
      fileRecordBytes += recordBytes;

      for (const item of format.droppedForRecord(record)) {
        dropped[item.category] = (dropped[item.category] ?? 0) + item.bytes;
      }

      for (const event of format.parseRecord(record, {
        file: file.path,
        source: file.source,
        recordIndex,
      })) {
        rawEvents.push(dropBase64Data(event, dropped));
      }
    });
    // `bytes` is the file's text as read. Without it (records built in
    // memory), count each record as one line of compact JSON.
    totalBytes += Number.isFinite(file.bytes) ? file.bytes : fileRecordBytes + file.records.length;
  }

  const numbered = numberEvents(rawEvents);
  const { events, references, savedBytes } = dedupeOutputs(numbered);

  const keptBytes = events.reduce(
    (total, event) => total + Buffer.byteLength(event.text ?? "", "utf8") + EVENT_OVERHEAD_BYTES,
    0,
  );

  const textBytes = events.reduce((total, event) => total + Buffer.byteLength(event.text ?? "", "utf8"), 0);
  // The pre-accounting definition, kept for the report's version-1 fields.
  const droppedBytes = dropped.metadata + dropped.reasoning + dropped.binary;

  return {
    events,
    stats: {
      files: files.length,
      records,
      events: events.length,
      inputBytes,
      keptBytes,
      droppedBytes,
      dropped,
      references,
      referencedBytes: savedBytes,
      // A reference's own marker text is sent, so the bytes it saved are the
      // repeated output minus the marker.
      bytes: accountBytes({
        total: totalBytes,
        kept: textBytes,
        repeated: savedBytes - events.reduce((sum, event) => sum + (event.ref ? Buffer.byteLength(event.text, "utf8") : 0), 0),
        dropped,
      }),
    },
  };
}

/**
 * Where every byte of the transcript files went. The named parts are
 * measured; `structure` is what is left of the conversation records: JSON
 * syntax and escaping, field names, ids, timestamps, roles, model names,
 * usage counters and line breaks. The parts add up to `total` exactly.
 *
 * If the named parts ever exceed the total (a counting bug), no part is made
 * negative to hide it: `structure` is 0 and `overcounted` says by how much the
 * parts exceed the total. It is 0 in every correct run.
 */
export function accountBytes({ total, kept, repeated = 0, narrowed = 0, dropped = {} }) {
  const parts = {
    kept,
    metadata: dropped.metadata ?? 0,
    reasoning: dropped.reasoning ?? 0,
    binary: dropped.binary ?? 0,
    toolDetails: dropped.toolDetails ?? 0,
    providerCopy: dropped.providerCopy ?? 0,
    repeated,
    narrowed,
  };
  const named = Object.values(parts).reduce((sum, bytes) => sum + bytes, 0);
  return { total, ...parts, structure: Math.max(0, total - named), overcounted: Math.max(0, named - total) };
}

/**
 * The byte accounting after a --window narrowing and reference restore:
 * `keptBytes` is the text of the events that are sent (before redaction) and
 * `narrowedBytes` the text of the events the window left out. A restored
 * reference moves its bytes from `repeated` back to `kept`.
 */
export function narrowBytes(bytes, { keptBytes, narrowedBytes = 0 }) {
  const restored = keptBytes - (bytes.kept - narrowedBytes);
  return accountBytes({
    total: bytes.total,
    kept: keptBytes,
    repeated: bytes.repeated - restored,
    narrowed: bytes.narrowed + narrowedBytes,
    dropped: bytes,
  });
}

function dropBase64Data(event, dropped) {
  if (typeof event.text !== "string" || !event.text.includes("base64,")) return event;
  let replaced = false;
  const text = event.text.replace(BASE64_DATA, (match) => {
    replaced = true;
    // The marker replaces the payload and is counted as kept text, so only
    // the difference was dropped.
    dropped.binary += Buffer.byteLength(match, "utf8") - MARKER_BYTES;
    return BASE64_MARKER;
  });
  return replaced ? { ...event, text } : event;
}

function jsonBytes(value) {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
}

/**
 * A timestamp window runs after dedupe, so a kept event can reference an
 * output whose original event was cut away. Restore the original text for
 * those, and report how many.
 *
 * @param {object[]} events windowed events
 * @param {object[]} original events before the window
 * @returns {{ events: object[], restored: number }}
 */
export function restoreMissingReferences(events, original) {
  const present = new Set(events.map((event) => event.id));
  const byId = new Map(original.map((event) => [event.id, event]));
  let restored = 0;
  const out = events.map((event) => {
    if (!event.ref || present.has(event.ref)) return event;
    const source = byId.get(event.ref);
    if (!source) return event;
    restored += 1;
    const { ref, ...rest } = event;
    return { ...rest, restored_ref: ref, text: source.text };
  });
  return { events: out, restored };
}
