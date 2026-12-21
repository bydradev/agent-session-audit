// Report output: Markdown for a person, JSON for a machine. Every string is
// redacted once more before it is written, so a finding cannot leak a secret
// the packer removed.

import { readFileSync } from "node:fs";
import { redactText } from "./redact.mjs";
import { effortLabel } from "./subq.mjs";
import { bySeverity } from "./schema.mjs";
import { findingKey, MATCHING_RULE, uniqueKeys } from "./compare.mjs";
import { requestIsClose, rulesDiffExceed, rulesDiffNote } from "./terminal.mjs";

// The tool's version, from package.json, which a release bumps: audit.json
// records the version that wrote it.
const TOOL_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const nf = new Intl.NumberFormat("en-US");

function escapeCell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function deepRedact(value, context) {
  if (typeof value === "string") return redactText(value, context).text;
  if (Array.isArray(value)) return value.map((item) => deepRedact(item, context));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepRedact(item, context)]));
  }
  return value;
}

function sessionName(path) {
  return String(path).split(/[\\/]/).pop() || String(path);
}

// The session byte accounting, in the order the report lists it. Each label
// names where those bytes went; the parts add up to bytesTotal.
export const BYTE_PARTS = [
  ["bytesKept", "kept and sent"],
  ["bytesStructure", "record structure (ids, timestamps, usage, JSON syntax)"],
  ["bytesToolDetails", "tool result details for the CLI's display"],
  ["bytesProviderCopy", "provider replay copies"],
  ["bytesMetadata", "storage metadata"],
  ["bytesReasoning", "private reasoning"],
  ["bytesBinary", "binary and base64"],
  ["bytesRepeated", "repeated outputs, referenced"],
  ["bytesNarrowed", "left out by --window"],
];

/**
 * The report's session block: counts plus the byte accounting. The fields of
 * the first version (inputBytes, keptBytes, droppedBytes, dropped,
 * references, referencedBytes) keep their names (values follow the refined
 * categories), so the
 * JSON is backward compatible.
 */
export function sessionSummary(stats = {}, bytes = stats.bytes) {
  const dropped = stats.dropped ?? {};
  const session = {
    files: stats.files ?? 0,
    records: stats.records ?? 0,
    events: stats.events ?? 0,
    inputBytes: stats.inputBytes ?? 0,
    keptBytes: stats.keptBytes ?? 0,
    droppedBytes: stats.droppedBytes ?? 0,
    dropped: { metadata: dropped.metadata ?? 0, reasoning: dropped.reasoning ?? 0, binary: dropped.binary ?? 0 },
    references: stats.references ?? 0,
    referencedBytes: stats.referencedBytes ?? 0,
    repeatedOutputs: stats.references ?? 0,
  };
  if (!bytes) return session;
  return {
    ...session,
    bytesTotal: bytes.total,
    bytesKept: bytes.kept,
    bytesStructure: bytes.structure,
    bytesToolDetails: bytes.toolDetails ?? 0,
    bytesProviderCopy: bytes.providerCopy ?? 0,
    bytesMetadata: bytes.metadata ?? 0,
    bytesReasoning: bytes.reasoning ?? 0,
    bytesBinary: bytes.binary ?? 0,
    bytesRepeated: bytes.repeated ?? 0,
    bytesNarrowed: bytes.narrowed ?? 0,
    bytesOvercounted: bytes.overcounted ?? 0,
  };
}

/** One line: the total and every non-zero part of the byte accounting. */
export function sessionBytesLine(session) {
  if (session?.bytesTotal === undefined) return "";
  const parts = BYTE_PARTS.filter(([key]) => key === "bytesKept" || session[key])
    .map(([key, label]) => `${nf.format(session[key] ?? 0)} ${label}`);
  const over = session.bytesOvercounted
    ? `; the parts exceed the total by ${nf.format(session.bytesOvercounted)} bytes (a counting bug, please report it)`
    : "";
  return `${nf.format(session.bytesTotal)} bytes read: ${parts.join(", ")}${over}`;
}

/**
 * The byte accounting as short lines for the terminal, one fact each: bytes
 * read, kept and sent, then what was not sent, by kind.
 */
export function sessionBytesLines(session) {
  if (session?.bytesTotal === undefined) return [];
  const lines = [`${nf.format(session.bytesTotal)} bytes read`, `${nf.format(session.bytesKept ?? 0)} bytes kept and sent`];
  const parts = BYTE_PARTS.filter(([key]) => key !== "bytesKept" && session[key]);
  if (parts.length) {
    const notSent = parts.reduce((sum, [key]) => sum + session[key], 0);
    lines.push(`${nf.format(notSent)} bytes not sent, by kind:`);
    for (const [key, label] of parts) lines.push(`  ${nf.format(session[key])} ${label}`);
  }
  if (session.bytesOvercounted) {
    lines.push(`the parts exceed the total by ${nf.format(session.bytesOvercounted)} bytes (a counting bug, please report it)`);
  }
  return lines;
}

/** How the page and the report describe an event's role. */
function eventRole(event) {
  if (event.kind === "tool_call") return "tool call";
  if (event.kind === "tool_result") return "tool result";
  return event.role ?? "event";
}

/**
 * Every event a finding in `findingLists` cites, with its estimated token
 * offset in the full request. The report passes the verified findings and the
 * cut runs' extra findings: an unverified finding's citation is not trusted,
 * so its events are left out. Evidence found in the rules, the diff or the PR
 * text names no event.
 */
export function citedEvents(findingLists, events = [], offsetOf = () => null) {
  const byId = new Map(events.map((event) => [event.id, event]));
  const cited = {};
  for (const finding of findingLists.flat()) {
    for (const item of finding?.evidence ?? []) {
      // A quote found in the cited command's output names that event too.
      for (const id of [item?.event_id, item?.found_in_output]) {
        if (item?.source || typeof id !== "string" || cited[id] || !byId.has(id)) continue;
        const event = byId.get(id);
        cited[id] = {
          offset: offsetOf(id),
          role: eventRole(event),
          ...(event.tool ? { tool: event.tool } : {}),
          text: event.text ?? "",
        };
      }
    }
  }
  return Object.fromEntries(Object.keys(cited).sort().map((id) => [id, cited[id]]));
}

// The computed key wins over any `key` the finding already carries.
function withKey(finding, key = findingKey(finding)) {
  return { ...finding, key };
}

/** The findings with keys unique within the list (see uniqueKeys). */
function withUniqueKeys(findings, taken = []) {
  const keys = uniqueKeys(findings, taken);
  return findings.map((finding, index) => withKey(finding, keys[index]));
}

function evidenceLine(item) {
  const where = item.source === "diff" ? " (in the diff)" : item.source === "rules" ? " (in the rules)" : item.source === "pr" ? " (in the PR text)" : "";
  const output = item.found_in_output ? ` (found in the command's output, \`${item.found_in_output}\`)` : "";
  return `- \`${item.event_id}\`${where}${output}${item.relocated_from ? ` (relocated from \`${item.relocated_from}\`)` : ""}${item.repaired_from ? ` (repaired from \`${item.repaired_from}\`)` : ""}: ${String(item.quote).replace(/\s+/g, " ").trim()}`;
}

const NOT_REVIEWED = "Savant returned without reviewing the session";

/** "Whole session: reviewed, 2 attempts (1 answered at once), 1 repair call". */
function readSummary(read) {
  const atOnce = read.attempts.filter((attempt) => attempt.answeredAtOnce).length;
  const attempts = `${nf.format(read.attempts.length)} attempt${read.attempts.length === 1 ? "" : "s"}${atOnce ? ` (${nf.format(atOnce)} answered at once)` : ""}`;
  const repairs = read.repairCalls ? `, ${nf.format(read.repairCalls)} repair call${read.repairCalls === 1 ? "" : "s"}` : "";
  return `${escapeCell(read.label)}: ${read.reviewed ? "reviewed" : "not reviewed"}, ${attempts}${repairs}`;
}

/** Where the rule files were read: the head commit or the working tree. */
export function rulesSourceText(source) {
  if (source?.kind === "commit") return `head commit ${source.short}`;
  return "working tree";
}

/**
 * What a read with no repair call shows: "none needed" only when repair calls
 * were allowed and none was skipped or failed (a skipped or failed one leaves
 * its reason on the unverified findings); otherwise a plain "none", since
 * reports from before `repair` was recorded cannot say.
 */
export function noRepairText({ repair = null, unverified = [] } = {}) {
  const missed = unverified.some((finding) => (finding.reasons ?? []).some((reason) => /^repair (not run|call failed)/.test(reason)));
  return repair === true && !missed ? "none needed" : "none";
}

/**
 * The per-read table (the whole session, each cut) from the report's
 * `reads`: measured tokens, time, attempts and repair calls.
 */
/**
 * A read's repair-calls cell. Each read records its own skipped and failed
 * repair calls (`repairSkipped`, `repairFailed`); "none needed" only when
 * repair calls were allowed and this read needed none. Reads recorded before
 * those fields existed fall back to `noRepairText`.
 */
export function repairCell(read, { repair = null, unverified = [] } = {}) {
  const failed = read.repairFailed ? ` (${nf.format(read.repairFailed)} failed)` : "";
  if (read.repairCalls) return `${nf.format(read.repairCalls)}${failed}`;
  if (read.repairSkipped) return "skipped";
  if (read.repairSkipped === undefined) return noRepairText({ repair, unverified });
  return repair === true ? "none needed" : "none";
}

export function readsTable(reads, { repair = null, unverified = [] } = {}) {
  const lines = ["## Reads", ""];
  lines.push("| Read | Input tokens | Output tokens | Time | Attempts | Repair calls |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const read of reads) {
    const attempts = read.attempts ?? [];
    const atOnce = attempts.filter((attempt) => attempt.answeredAtOnce).length;
    const label = read.label ?? (read.budget == null ? "Whole session" : `First ${nf.format(read.budget)}`);
    lines.push(
      `| ${escapeCell(label)}${read.reviewed === false ? " (not reviewed)" : ""} | ${nf.format(read.promptTokens ?? 0)} | ${nf.format(read.completionTokens ?? 0)} | ${(read.seconds ?? 0).toFixed(1)} s | ${nf.format(attempts.length)}${atOnce ? ` (${nf.format(atOnce)} answered at once)` : ""} | ${repairCell(read, { repair, unverified })} |`,
    );
  }
  lines.push("");
  if (reads.some((read) => read.reviewed === false)) {
    lines.push(`Not reviewed: ${NOT_REVIEWED} on every attempt, so that read gives no verdict.`, "");
  }
  return lines;
}

/**
 * @param {{
 *   generatedAt?: string, version?: string, model: string, baseUrl: string,
 *   session: object, redactions: object, pack: object, narrowing?: object|null,
 *   usage?: object, durationMs?: number, costUSD?: number,
 *   pricing?: { source: string, checked: string },
 *   results: { verified: object[], unverified: object[] },
 *   comparison?: object[], maxFindings?: number, findingsDropped?: number,
 *   homeDir?: string, sessionFiles?: string[],
 *   contextLimit?: number, source?: { cli: string, repository: string|null, files: number },
 *   sessionSummary?: object, calls?: number,
 *   events?: object[], eventOffset?: (id: string) => number|null,
 * }} input
 */
export function buildReport(input) {
  const context = { homeDir: input.homeDir };
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  // Keys come from the findings before redaction, like the comparison's, so
  // both sides stay equal after the report is redacted.
  const fullFindings = input.results.verified.map((item) => item.finding ?? item);
  const verified = withUniqueKeys(fullFindings);
  // The comparison holds the full run's finding objects; each takes the key
  // that finding has in findings.verified, so repeated keys stay apart.
  const verifiedKey = new Map(fullFindings.map((finding, index) => [finding, verified[index].key]));
  const fullKey = (finding) => verifiedKey.get(finding) ?? findingKey(finding);
  const unverifiedKeyed = withUniqueKeys(input.results.unverified.map((item) => item.finding ?? item));
  const unverified = input.results.unverified.map((item, index) => ({
    ...unverifiedKeyed[index],
    reasons: item.reasons ?? [],
  }));
  const session = input.sessionSummary ?? sessionSummary(input.session);
  const byType = {};
  for (const finding of verified) byType[finding.type] = (byType[finding.type] ?? 0) + 1;
  const unverifiedByType = {};
  for (const finding of unverified) {
    unverifiedByType[finding.type] = (unverifiedByType[finding.type] ?? 0) + 1;
  }
  const types = [...new Set([...Object.keys(byType), ...Object.keys(unverifiedByType)])].sort();

  const usage = input.usage ?? {};
  const lines = [];
  lines.push("# Agent session audit", "");
  lines.push("| | |", "| --- | --- |");
  lines.push(`| Generated | ${generatedAt} |`);
  lines.push(`| Model | \`${input.model}\` at ${input.baseUrl} |`);
  if (input.effort) lines.push(`| Effort | ${effortLabel(input.effort)} |`);
  if (input.source?.cli) {
    lines.push(`| Source | ${input.source.cli}${input.source.repository ? `, ${escapeCell(input.source.repository)}` : ""} |`);
  }
  lines.push(`| Session | ${nf.format(session.files)} transcript file(s), ${nf.format(session.events)} events, ${nf.format(session.repeatedOutputs)} repeated output(s) referenced |`);
  if (session.bytesTotal !== undefined) lines.push(`| Bytes | ${sessionBytesLine(session)} |`);
  lines.push(`| Redactions | ${nf.format(input.redactions.total)}${input.redactions.total ? ` (${Object.entries(input.redactions.counts).map(([k, v]) => `${k} ${nf.format(v)}`).join(", ")})` : ""} |`);
  const usageText = (u) =>
    u?.prompt_tokens === undefined
      ? "not reported by the API"
      : `${nf.format(u.prompt_tokens)} prompt + ${nf.format(u.completion_tokens ?? 0)} completion`;
  const runsLabel = (input.runs ?? 1) > 1 ? `Full session, ${input.runs} runs, measured` : "Full session call, measured";
  lines.push(`| One request, estimated | ${nf.format(input.pack.estimate)} tokens${input.contextLimit ? ` of the ${nf.format(input.contextLimit)} limit` : ""} |`);
  lines.push(`| ${runsLabel} | ${usageText(usage)} |`);
  if (input.pack.eventsTokens !== undefined) {
    lines.push(
      `| Request split | ${nf.format(input.pack.eventsTokens)} events, ${nf.format(input.pack.rulesTokens ?? 0)} rules, ${nf.format(input.pack.diffTokens ?? 0)} diff, ${nf.format(input.pack.prTokens ?? 0)} PR text, ${nf.format(input.pack.instructionsTokens ?? 0)} instructions (estimated tokens) |`,
    );
  }
  if (input.calls !== undefined) lines.push(`| Calls | ${nf.format(input.calls)} to Savant |`);
  if (input.totalUsage) {
    lines.push(`| All calls, measured | ${usageText(input.totalUsage)} |`);
  }
  if (input.rulesSource) lines.push(`| Rules read from | ${rulesSourceText(input.rulesSource)} |`);
  if (input.reads?.length) lines.push(`| Reads | ${input.reads.map(readSummary).join("; ")} |`);
  lines.push(`| Time | ${((input.durationMs ?? 0) / 1000).toFixed(1)} s |`);
  lines.push(`| Cost | $${(input.costUSD ?? 0).toFixed(2)} (SubQ list price; free at the time of writing) |`);
  if (input.narrowing) {
    const narrowed = input.narrowing;
    const describe = (part) => {
      const left =
        part.droppedEvents != null
          ? `${nf.format(part.droppedEvents)} event(s)`
          : `${nf.format(part.droppedFiles ?? 0)} subagent file(s), ${nf.format(part.droppedBytes ?? 0)} bytes`;
      return `${part.kind}${part.range ? ` ${part.range}` : ""}: ${left} left out`;
    };
    const parts = narrowed.parts ?? [narrowed];
    const restored = narrowed.restoredReferences
      ? `; ${nf.format(narrowed.restoredReferences)} referenced output(s) restored`
      : "";
    lines.push(`| Narrowing | ${parts.map(describe).join("; ")}${restored} |`);
  }
  if (input.findingsDropped) {
    lines.push(`| Findings cap | ${nf.format(input.findingsDropped)} finding(s) over the limit were dropped |`);
  }
  if ((input.runs ?? 1) > 1) {
    lines.push(`| Runs | ${nf.format(input.runs)} per arm, findings merged |`);
  }
  if (input.skipped?.length) {
    const bytes = input.skipped.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
    lines.push(`| Skipped | ${nf.format(input.skipped.length)} non-transcript file(s), ${nf.format(bytes)} bytes |`);
  }
  lines.push("");

  if (input.reads?.length) lines.push(...readsTable(input.reads, { repair: input.repair ?? null, unverified }));

  lines.push("## Summary", "");
  lines.push("| Type | Verified | Unverified |", "| --- | ---: | ---: |");
  for (const type of types) {
    lines.push(`| ${type} | ${nf.format(byType[type] ?? 0)} | ${nf.format(unverifiedByType[type] ?? 0)} |`);
  }
  if (input.reviewed === false) lines.push("| (not reviewed) | – | – |");
  else if (types.length === 0) lines.push("| (none) | 0 | 0 |");
  lines.push("");

  lines.push("## Verified findings", "");
  if (input.reviewed === false) {
    lines.push(
      `**${NOT_REVIEWED}.** Every attempt answered at once, with an empty list in under ${nf.format(input.reads?.find((read) => read.arm === "full")?.atOnceBelow ?? 1000)} output tokens, so this is not a verdict on the session. Running the audit again may work.`,
      "",
    );
  } else if (verified.length === 0) {
    lines.push("No verified findings.", "");
  } else {
    // Most severe first, as on the page and in the terminal.
    [...verified].sort(bySeverity).forEach((finding, index) => {
      const seen = finding.run_count > 1 ? `, seen in ${finding.run_count} runs` : "";
      lines.push(`### ${index + 1}. ${finding.type} (${finding.severity}${seen})`, "");
      lines.push(`**Rule or claim:** ${finding.rule}`, "");
      lines.push("**Evidence:**", "");
      for (const item of finding.evidence ?? []) lines.push(evidenceLine(item));
      if (finding.missing_check) lines.push("", `**Missing check:** \`${finding.missing_check}\``);
      lines.push("", `**Why:** ${finding.explanation}`, "");
    });
  }

  lines.push("## Unverified findings", "");
  lines.push(
    "These failed the local evidence check and are kept out of the main list. The check proves the evidence exists, not that a finding is right.",
    "",
  );
  if (input.reviewed === false) {
    lines.push("Not reviewed.", "");
  } else if (unverified.length === 0) {
    lines.push("None.", "");
  } else {
    for (const finding of unverified) {
      lines.push(`- \`${finding.type}\` (${finding.severity}): ${finding.reasons.join("; ")}. Claim: ${finding.rule}`);
    }
    lines.push("");
  }

  if (input.comparison?.length) {
    lines.push("## Comparison", "");
    lines.push(
      "The same audit with the transcript cut off after its first events, at a smaller budget: what a read cut short keeps and misses. A cut can only find what lies inside it, and it is not compared with reading the session in overlapping pieces.",
      MATCHING_RULE,
      "",
    );
    lines.push("| Budget (tokens) | Estimated | Events kept | Findings kept | Lost | Extra |", "| ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const cut of input.comparison) {
      const state = cut.notReviewed ? "not reviewed" : cut.notRun ? "not run" : cut.error ? "error" : cut.skipped ? "skipped" : null;
      // Unavailable (null) for a cut that measured nothing.
      const count = (list) => (list === null ? "–" : nf.format(list?.length ?? 0));
      lines.push(
        `| ${nf.format(cut.budget)} | ${state ? state : nf.format(cut.estimate ?? 0)} | ${state ? "–" : nf.format(cut.includedEvents ?? 0)} | ${count(cut.kept)} | ${count(cut.lost)} | ${count(cut.extra)} |`,
      );
    }
    lines.push("");
    // A cut's budget covers the session's events only; the rules and diff
    // are sent on top. Say so where they alone exceed the budget.
    const notes = input.comparison.filter((cut) => rulesDiffExceed(cut.budget, cut.rulesDiffTokens));
    if (notes.length) {
      lines.push(
        "A cut's budget covers the session's events only; the rules, the diff and the instructions are sent on top, so the Estimated column (the whole request) can be larger.",
        "",
      );
      for (const cut of notes) lines.push(`> ${rulesDiffNote(cut.budget, cut.rulesDiffTokens)}`);
      lines.push("");
    }
    for (const cut of input.comparison) {
      // As cutSize in src/terminal.mjs, in full numbers: "200,000 of the
      // session (676,000 with rules and diff)" when the request is much larger.
      const name = requestIsClose(cut.budget, cut.estimate) || cut.skipped
        ? nf.format(cut.budget)
        : `${nf.format(cut.budget)} of the session (${nf.format(cut.estimate)} with rules and diff)`;
      if (cut.notRun || cut.notReviewed) {
        lines.push(`- ${name}: ${cut.error}`);
      } else if (cut.error) {
        lines.push(`- ${name}: the cut run failed: ${cut.error}`);
      } else if (cut.skipped) {
        lines.push(`- ${name}: skipped, the whole transcript is ${nf.format(cut.estimate ?? 0)} estimated tokens`);
      } else if (cut.lost?.length) {
        lines.push(`- ${name} lost: ${cut.lost.map((f) => `\`${f.type}\` ${escapeCell(f.rule).slice(0, 80)}`).join("; ")}`);
      } else {
        lines.push(`- ${name}: no verified finding lost.`);
      }
      if (cut.extra?.length) {
        lines.push(
          `- ${name} extra: ${cut.extra.map((f) => `\`${f.type}\` ${escapeCell(f.rule).slice(0, 80)}`).join("; ")}`,
        );
      }
    }
    lines.push("");
  }

  lines.push("## What this does not prove", "");
  lines.push(
    "- The evidence check proves the cited event exists and the quote appears there; it does not prove the finding is correct.",
    "- A finding the model missed is invisible here: this measures what was reported, not everything wrong in the session.",
    "- On a real session there is no answer key, so \"lost\" and \"extra\" findings can reflect run-to-run variation, not only what the cut missed.",
    "- The token estimate is bytes / 4 with a margin; the API's usage figures are the measured ones.",
    "",
  );

  // Extra keys never repeat a verified key, so a JSON reader cannot join a
  // cut-only finding to the full run's finding by key.
  const extraFindings = (input.comparison ?? []).map((cut) =>
    withUniqueKeys(cut.extra ?? [], verified.map((finding) => finding.key)),
  );
  const events = citedEvents([verified, ...extraFindings], input.events ?? [], input.eventOffset);

  const json = deepRedact(
    {
      version: 1,
      generatedAt,
      tool: { name: "agent-session-audit", version: input.version ?? TOOL_VERSION },
      model: input.model,
      // The reasoning effort asked for (--effort): "low", "high" or "max".
      effort: input.effort ?? null,
      baseUrl: input.baseUrl,
      contextLimit: input.contextLimit ?? null,
      source: input.source ?? null,
      sessionFiles: (input.sessionFiles ?? []).map(sessionName),
      skipped: (input.skipped ?? []).map((file) => ({ name: sessionName(file.path), bytes: file.bytes })),
      session,
      redactions: input.redactions,
      pack: input.pack,
      narrowing: input.narrowing ?? null,
      usage,
      totalUsage: input.totalUsage ?? null,
      calls: input.calls ?? null,
      durationMs: input.durationMs ?? null,
      costUSD: input.costUSD ?? 0,
      pricing: input.pricing ?? null,
      maxFindings: input.maxFindings ?? null,
      runs: input.runs ?? 1,
      repair: input.repair ?? null,
      findingsDropped: input.findingsDropped ?? 0,
      reviewed: input.reviewed ?? true,
      reads: input.reads ?? [],
      rulesSource: input.rulesSource ?? null,
      findings: { verified, unverified },
      events,
      comparison: (input.comparison ?? []).map((cut, index) => ({
        budget: cut.budget,
        skipped: cut.skipped ?? null,
        error: cut.error ?? null,
        ...(cut.notReviewed ? { notReviewed: true } : {}),
        ...(cut.notRun ? { notRun: true } : {}),
        estimate: cut.estimate ?? null,
        // Estimated tokens of the rules and diff in the cut's request; absent
        // in reports written before it was recorded.
        ...(Number.isFinite(cut.rulesDiffTokens) ? { rulesDiffTokens: cut.rulesDiffTokens } : {}),
        includedEvents: cut.includedEvents ?? null,
        droppedEvents: cut.droppedEvents ?? null,
        endOffset: cut.endOffset ?? null,
        // null: a cut never reviewed or never sent measured nothing.
        kept: cut.kept === null ? null : (cut.kept ?? []).map(fullKey),
        lost: cut.lost === null ? null : (cut.lost ?? []).map(fullKey),
        extra: cut.extra === null ? null : extraFindings[index].map((finding) => finding.key),
        extraFindings: cut.extra === null ? null : extraFindings[index],
      })),
    },
    context,
  );

  return { markdown: redactText(lines.join("\n"), context).text, json };
}

/** One line for the terminal: counts by type, tokens, cost and time. */
export function summaryLine({ results, pack, usage, costUSD = 0, durationMs = 0 }) {
  const counts = {};
  for (const item of results.verified) {
    const finding = item.finding ?? item;
    counts[finding.type] = (counts[finding.type] ?? 0) + 1;
  }
  const parts = Object.entries(counts).map(([type, count]) => `${count} ${type}`);
  const tokenCount = (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0);
  const tokenText = tokenCount ? `${nf.format(tokenCount)} tokens` : `${nf.format(pack.estimate)} tokens (estimated)`;
  return (
    `${parts.length ? parts.join(", ") : "no verified findings"}` +
    `; ${tokenText}; $${costUSD.toFixed(2)}; ${(durationMs / 1000).toFixed(1)} s` +
    `; ${results.unverified.length} unverified`
  );
}
