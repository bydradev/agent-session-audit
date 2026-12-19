// The end-of-run summary a person can read without opening the report:
// findings by type and severity, the comparison as small bars, each finding
// in one or two lines with how far apart its cited events are (from 1K
// tokens apart), the two token
// figures (always labelled), time and cost.

import os from "node:os";
import { redactText } from "./redact.mjs";
import { bySeverity } from "./schema.mjs";
import { effortLabel } from "./subq.mjs";
import { byteLength, estimateTokens } from "./tokens.mjs";
import { cleanText, createStyle, cutSize, formatDuration, formatNumber, padVisible, shortTokens } from "./terminal.mjs";

/** The two token figures, labelled the same way everywhere they appear. */
export const TOKEN_LABELS = Object.freeze({
  request: "One request, estimated",
  measured: "All calls, measured",
});

const TYPE_ORDER = ["rule_break", "overstated_claim", "skipped_check"];
const MAX_LISTED = 10;

/** Said instead of any findings count when no attempt was reviewed. */
export const NOT_REVIEWED = "Savant returned without reviewing the session";

// Mirrors formatEvent in src/pack.mjs: "[E000123] role/tool: text".
function eventLine(event) {
  const label = event.tool ? `${event.role ?? "event"}/${event.tool}` : (event.role ?? "event");
  return `[${event.id}] ${label}: ${event.text ?? ""}`;
}

/**
 * Where each event starts in the packed request, in estimated tokens from the
 * start of the request (system prompt, rules, PR text and diff come first).
 *
 * This computes the offsets from the pack itself. If events later carry their
 * own `offset` (in estimated tokens from the start of the request), swap this
 * helper for a lookup of that field; nothing else here depends on how the
 * offsets are found.
 *
 * @returns {Map<string, number>} event id -> estimated token offset
 */
export function eventTokenOffsets(events, packed) {
  const offsets = new Map();
  let bytes = 0;
  const sections = packed?.sections ?? {};
  if (packed?.messages && typeof sections.sessionEvents === "string") {
    const total = packed.messages.reduce((sum, message) => sum + byteLength(String(message.content ?? "")), 0);
    const user = packed.messages.find((message) => message.role === "user")?.content ?? "";
    const eventsAt = String(user).lastIndexOf(sections.sessionEvents);
    // Everything before the events section, plus its "## Session events" heading.
    const afterEvents = eventsAt >= 0 ? byteLength(String(user).slice(eventsAt + sections.sessionEvents.length)) : 0;
    bytes = total - afterEvents - byteLength(sections.sessionEvents) + byteLength("## Session events\n\n");
  }
  for (const event of events ?? []) {
    offsets.set(event.id, estimateTokens(bytes));
    bytes += byteLength(eventLine(event)) + 1;
  }
  return offsets;
}

/**
 * How far apart a finding's cited events are, from their token offsets.
 * Citations whose quote was found in the rules, the diff or the PR text
 * (`source` set by the evidence check) are not session events and are left
 * out, as in the report's cited events.
 */
export function evidenceSpread(finding, offsets) {
  const ids = [...new Set((finding?.evidence ?? []).filter((item) => !item?.source).map((item) => item?.event_id).filter(Boolean))];
  const positions = ids.map((id) => offsets.get(id)).filter((value) => typeof value === "number");
  if (positions.length === 0) return { events: ids.length, positions: [], distance: null };
  const first = Math.min(...positions);
  const last = Math.max(...positions);
  return { events: ids.length, positions: [first, last], distance: last - first };
}

// Below this many estimated tokens apart, the distance between cited events
// says nothing worth reading and is left out.
export const MIN_SHOWN_DISTANCE = 1000;

export function spreadText(spread) {
  if (spread.positions.length === 0) return "cites rules or the diff only";
  const [first, last] = spread.positions;
  if (spread.events === 1) return `1 event cited, ${shortTokens(first)} tokens into the request`;
  if (spread.distance < MIN_SHOWN_DISTANCE) return `${spread.events} events cited`;
  return `${spread.events} events cited, ${shortTokens(spread.distance)} tokens apart (at ${shortTokens(first)} and ${shortTokens(last)})`;
}

// Model output is untrusted: drop control characters (so it cannot drive the
// terminal or hide a secret from the redactor), redact it and fold it onto
// one line.
function safe(text) {
  return redactText(cleanText(String(text ?? "")), { homeDir: os.homedir() }).text.replace(/\s+/g, " ").trim();
}

function shorten(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function measuredTokens(usage) {
  if (!usage) return 0;
  if (typeof usage.total_tokens === "number") return usage.total_tokens;
  return (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
}

function typeCounts(verified) {
  const counts = {};
  for (const item of verified) {
    const finding = item.finding ?? item;
    counts[finding.type] = (counts[finding.type] ?? 0) + 1;
  }
  return counts;
}

function orderedTypes(counts) {
  return Object.keys(counts).sort(
    (a, b) => (TYPE_ORDER.indexOf(a) + 1 || 99) - (TYPE_ORDER.indexOf(b) + 1 || 99) || (a < b ? -1 : 1),
  );
}

/** The one-line summary (--quiet prints only this). Both token figures labelled. */
export function oneLineSummary({ verified, unverified, estimate, usage, costUSD = 0, durationMs = 0, reviewed = true }) {
  const counts = typeCounts(verified);
  const parts = orderedTypes(counts).map((type) => `${counts[type]} ${type}`);
  const measured = measuredTokens(usage);
  const result = !reviewed ? NOT_REVIEWED : parts.length ? parts.join(", ") : "no verified findings";
  return (
    result +
    `; ${TOKEN_LABELS.request}: ${formatNumber(estimate)} tokens` +
    `; ${TOKEN_LABELS.measured}: ${measured ? `${formatNumber(measured)} tokens` : "not reported"}` +
    `; $${costUSD.toFixed(2)}; ${(durationMs / 1000).toFixed(1)} s; ${unverified.length} unverified`
  );
}

function bar(style, count, max, width = 20) {
  const filled = max > 0 ? Math.round((count / max) * width) : 0;
  const shown = count > 0 ? Math.max(1, filled) : 0;
  const char = style.unicode ? "█" : "#";
  return style.cyan(char.repeat(shown)) + " ".repeat(width - shown);
}

/**
 * The summary as text. `stream` decides colour (a TTY without NO_COLOR) and
 * whether bars use block characters.
 */
export function summaryText({
  verified = [],
  unverified = [],
  comparison = [],
  events = [],
  packed,
  usage,
  costUSD = 0,
  durationMs = 0,
  effort,
  stream,
  env = process.env,
  reviewed = true,
  attempts,
}) {
  const style = createStyle(stream, env);
  const out = [];
  const counts = typeCounts(verified);
  const types = orderedTypes(counts);
  const headline = verified.length
    ? `${verified.length} verified finding${verified.length === 1 ? "" : "s"} (${types.map((type) => `${counts[type]} ${type}`).join(", ")})`
    : "no verified findings";
  out.push("");
  if (!reviewed) {
    const tried = attempts ? ` (${attempts} attempt${attempts === 1 ? "" : "s"}, each answered at once)` : "";
    out.push(`  ${style.bold("Result")}   ${style.yellow(NOT_REVIEWED)}${tried}`);
  } else {
    out.push(`  ${style.bold("Result")}   ${headline}, ${unverified.length} unverified`);
  }

  if (types.length) {
    out.push("");
    out.push(`  ${style.bold("By type")}`);
    for (const type of types) {
      const severities = {};
      for (const item of verified) {
        const finding = item.finding ?? item;
        if (finding.type === type) severities[finding.severity] = (severities[finding.severity] ?? 0) + 1;
      }
      const detail = Object.keys(severities)
        .sort((a, b) => bySeverity({ severity: a }, { severity: b }))
        .map((severity) => style.severity(severity, `${severities[severity]} ${severity}`))
        .join(", ");
      out.push(`    ${type.padEnd(18)} ${String(counts[type]).padStart(3)}   ${detail}`);
    }
  }

  if (comparison.length) {
    const rows = [
      // count null: nothing was reviewed, so no count is shown (never a 0).
      { label: "Whole session", tokens: packed?.estimate, count: reviewed ? verified.length : null, note: reviewed ? "" : "not reviewed" },
      ...[...comparison]
        .sort((a, b) => b.budget - a.budget)
        .map((cut) => {
          // The long form ("First 200K of the session") when the request is
          // much larger than the budget; the size column is the request.
          const label = `First ${cutSize(cut.budget, cut.estimate).replace(/ \(.*\)$/, "")}`;
          if (cut.notRun) return { label, tokens: cut.budget, count: null, note: "not run" };
          if (cut.notReviewed) return { label, tokens: cut.estimate ?? cut.budget, count: null, note: "not reviewed: every attempt answered at once" };
          if (cut.error) return { label, tokens: cut.budget, count: 0, note: "call failed" };
          // A skipped cut would have sent the whole request: its size is the
          // whole session's request, not the transcript-only estimate.
          if (cut.skipped) {
            return reviewed
              ? { label, tokens: packed?.estimate ?? cut.estimate, count: verified.length, note: "skipped: the whole session fits" }
              : { label, tokens: packed?.estimate ?? cut.estimate, count: null, note: "skipped: the whole session fits; not reviewed" };
          }
          // As on the HTML page: the bar and number are the whole-session
          // findings this cut also found (kept); then what it lost, and what
          // only this cut reported. compare.mjs decides what counts as the
          // same finding.
          const kept = (cut.kept ?? []).length;
          const notes = [`${(cut.lost ?? []).length} lost`];
          if (cut.extra?.length) notes.push(`${cut.extra.length} more reported only by this cut`);
          return { label, tokens: cut.estimate, count: kept, note: notes.join(", ") };
        }),
    ];
    const max = Math.max(1, ...rows.map((row) => row.count ?? 0));
    const labelWidth = Math.max(15, ...rows.map((row) => row.label.length));
    out.push("");
    out.push(`  ${style.bold("Found at each context size")}  ${style.dim("(sizes: one request, estimated)")}`);
    // With no whole-session findings there is nothing for a cut to keep:
    // say so, and list only what a cut adds (its own findings, a skip or a failure).
    // A never-reviewed session keeps its rows ("–", "not reviewed"): it is not "no findings".
    if (reviewed && verified.length === 0) {
      out.push(`    ${style.dim("No whole-session findings, so none for a cut to keep.")}`);
      for (const row of rows.slice(1)) {
        const note = row.note.replace(/^0 lost(, )?/, "");
        if (note) out.push(`    ${row.label.padEnd(labelWidth)} ${style.dim(note)}`);
      }
    }
    if (verified.length || !reviewed) rows.forEach((row, index) => {
      const size = row.tokens ? `${shortTokens(row.tokens)} tokens` : "";
      // Each cut's count is out of the whole session's verified findings.
      const outOf = index === 0 ? " verified" : ` of the ${verified.length} above`;
      out.push(
        `    ${row.label.padEnd(labelWidth)} ${size.padEnd(14)} ${bar(style, row.count ?? 0, max)} ${(row.count === null ? "–" : String(row.count)).padStart(2)}${row.count === null || !reviewed ? "" : outOf}${row.note ? `  ${style.dim(row.note)}` : ""}`,
      );
    });
  }

  if (verified.length) {
    const offsets = eventTokenOffsets(events, packed);
    out.push("");
    out.push(`  ${style.bold("Findings")}`);
    // Most severe first, numbered as in the HTML and Markdown reports.
    [...verified].sort(bySeverity).slice(0, MAX_LISTED).forEach((item, index) => {
      const finding = item.finding ?? item;
      const rule = shorten(safe(finding.rule ?? finding.explanation ?? ""), 96);
      const number = `${index + 1}.`.padStart(4);
      out.push(`  ${number} ${padVisible(style.severity(finding.severity, finding.severity ?? "?"), 8)} ${finding.type}: ${rule}`);
      const extra = finding.type === "skipped_check" && finding.missing_check ? `; missing: ${shorten(safe(finding.missing_check), 40)}` : "";
      out.push(`       ${style.dim(spreadText(evidenceSpread(finding, offsets)) + extra)}`);
    });
    if (verified.length > MAX_LISTED) out.push(`       … ${verified.length - MAX_LISTED} more in the report`);
  }

  const measured = measuredTokens(usage);
  out.push("");
  out.push(`  ${style.bold("Tokens")}   ${padVisible(formatNumber(packed?.estimate ?? 0), 11)} ${TOKEN_LABELS.request}`);
  out.push(`           ${padVisible(measured ? formatNumber(measured) : "-", 11)} ${TOKEN_LABELS.measured}${measured ? "" : " (not reported)"}`);
  out.push(`  ${style.bold("Time")}     ${formatDuration(durationMs)}`);
  out.push(`  ${style.bold("Cost")}     $${costUSD.toFixed(2)}`);
  if (effort) out.push(`  ${style.bold("Effort")}   ${effortLabel(effort)}`);
  out.push("");
  return out.join("\n");
}
