// Report output: Markdown for a person, JSON for a machine. Every string is
// redacted once more before it is written, so a finding cannot leak a secret
// the packer removed.

import { redactText } from "./redact.mjs";
import { findingKey } from "./compare.mjs";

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

/**
 * @param {{
 *   generatedAt?: string, version?: string, model: string, baseUrl: string,
 *   session: object, redactions: object, pack: object, narrowing?: object|null,
 *   usage?: object, durationMs?: number, costUSD?: number,
 *   pricing?: { source: string, checked: string },
 *   results: { verified: object[], unverified: object[] },
 *   comparison?: object[], maxFindings?: number, findingsDropped?: number,
 *   homeDir?: string, sessionFiles?: string[],
 * }} input
 */
export function buildReport(input) {
  const context = { homeDir: input.homeDir };
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const verified = input.results.verified.map((item) => item.finding ?? item);
  const unverified = input.results.unverified.map((item) => ({
    ...(item.finding ?? item),
    reasons: item.reasons ?? [],
  }));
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
  lines.push(`| Session | ${nf.format(input.session.files)} transcript file(s), ${nf.format(input.session.events)} events |`);
  lines.push(`| Bytes | ${nf.format(input.session.keptBytes)} kept of ${nf.format(input.session.inputBytes)} (${nf.format(input.session.references)} repeated output(s) referenced, ${nf.format(input.session.referencedBytes)} bytes saved) |`);
  lines.push(`| Redactions | ${nf.format(input.redactions.total)}${input.redactions.total ? ` (${Object.entries(input.redactions.counts).map(([k, v]) => `${k} ${nf.format(v)}`).join(", ")})` : ""} |`);
  const usageText = (u) =>
    u?.prompt_tokens === undefined
      ? "not reported by the API"
      : `${nf.format(u.prompt_tokens)} prompt + ${nf.format(u.completion_tokens ?? 0)} completion`;
  const runsLabel = (input.runs ?? 1) > 1 ? `full arm, ${input.runs} runs` : "full call";
  lines.push(`| Tokens (${runsLabel}) | ${nf.format(input.pack.estimate)} estimated; ${usageText(usage)} |`);
  if (input.totalUsage) {
    lines.push(`| Tokens (all calls) | ${usageText(input.totalUsage)} |`);
  }
  lines.push(`| Time | ${((input.durationMs ?? 0) / 1000).toFixed(1)} s |`);
  lines.push(`| Cost | $${(input.costUSD ?? 0).toFixed(2)} (SubQ list price; free at the time of writing) |`);
  if (input.narrowing) {
    const narrowed = input.narrowing;
    const describe = (part) => {
      const left =
        part.droppedEvents != null
          ? `${nf.format(part.droppedEvents)} event(s)`
          : `${nf.format(part.droppedFiles ?? 0)} subagent file(s), ${nf.format(part.droppedBytes ?? 0)} bytes`;
      return `${part.kind}: ${left} left out`;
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

  lines.push("## Summary", "");
  lines.push("| Type | Verified | Unverified |", "| --- | ---: | ---: |");
  for (const type of types) {
    lines.push(`| ${type} | ${nf.format(byType[type] ?? 0)} | ${nf.format(unverifiedByType[type] ?? 0)} |`);
  }
  if (types.length === 0) lines.push("| (none) | 0 | 0 |");
  lines.push("");

  lines.push("## Verified findings", "");
  if (verified.length === 0) {
    lines.push("No verified findings.", "");
  } else {
    verified.forEach((finding, index) => {
      const seen = finding.run_count > 1 ? `, seen in ${finding.run_count} runs` : "";
      lines.push(`### ${index + 1}. ${finding.type} (${finding.severity}${seen})`, "");
      lines.push(`**Rule or claim:** ${finding.rule}`, "");
      lines.push("**Evidence:**", "");
      for (const item of finding.evidence ?? []) {
        lines.push(
          `- \`${item.event_id}\`${item.relocated_from ? ` (relocated from \`${item.relocated_from}\`)` : ""}${item.repaired_from ? ` (repaired from \`${item.repaired_from}\`)` : ""}: ${String(item.quote).replace(/\s+/g, " ").trim()}`,
        );
      }
      if (finding.missing_check) lines.push("", `**Missing check:** \`${finding.missing_check}\``);
      lines.push("", `**Why:** ${finding.explanation}`, "");
    });
  }

  lines.push("## Unverified findings", "");
  lines.push(
    "These failed the local evidence check and are kept out of the main list. The check proves the evidence exists, not that a finding is right.",
    "",
  );
  if (unverified.length === 0) {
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
      "The same audit with the transcript cut to a smaller context budget, showing what a small-context run loses.",
      "",
    );
    lines.push("| Budget (tokens) | Estimated | Events kept | Findings kept | Lost | Extra |", "| ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const cut of input.comparison) {
      const state = cut.error ? "error" : cut.skipped ? "skipped" : null;
      lines.push(
        `| ${nf.format(cut.budget)} | ${state ? state : nf.format(cut.estimate ?? 0)} | ${state ? "–" : nf.format(cut.includedEvents ?? 0)} | ${nf.format(cut.kept?.length ?? 0)} | ${nf.format(cut.lost?.length ?? 0)} | ${nf.format(cut.extra?.length ?? 0)} |`,
      );
    }
    lines.push("");
    for (const cut of input.comparison) {
      if (cut.error) {
        lines.push(`- ${nf.format(cut.budget)}: the cut run failed: ${cut.error}`);
      } else if (cut.skipped) {
        lines.push(`- ${nf.format(cut.budget)}: skipped, the whole transcript is ${nf.format(cut.estimate ?? 0)} estimated tokens`);
      } else if (cut.lost?.length) {
        lines.push(`- ${nf.format(cut.budget)} lost: ${cut.lost.map((f) => `\`${f.type}\` ${escapeCell(f.rule).slice(0, 80)}`).join("; ")}`);
      } else {
        lines.push(`- ${nf.format(cut.budget)}: no verified finding lost.`);
      }
      if (cut.extra?.length) {
        lines.push(
          `- ${nf.format(cut.budget)} extra: ${cut.extra.map((f) => `\`${f.type}\` ${escapeCell(f.rule).slice(0, 80)}`).join("; ")}`,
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

  const json = deepRedact(
    {
      version: 1,
      generatedAt,
      tool: { name: "agent-session-audit", version: input.version ?? "0.1.0" },
      model: input.model,
      baseUrl: input.baseUrl,
      sessionFiles: (input.sessionFiles ?? []).map(sessionName),
      skipped: (input.skipped ?? []).map((file) => ({ name: sessionName(file.path), bytes: file.bytes })),
      session: input.session,
      redactions: input.redactions,
      pack: input.pack,
      narrowing: input.narrowing ?? null,
      usage,
      totalUsage: input.totalUsage ?? null,
      durationMs: input.durationMs ?? null,
      costUSD: input.costUSD ?? 0,
      pricing: input.pricing ?? null,
      maxFindings: input.maxFindings ?? null,
      runs: input.runs ?? 1,
      findingsDropped: input.findingsDropped ?? 0,
      findings: { verified, unverified },
      comparison: (input.comparison ?? []).map((cut) => ({
        budget: cut.budget,
        skipped: cut.skipped ?? null,
        error: cut.error ?? null,
        estimate: cut.estimate ?? null,
        includedEvents: cut.includedEvents ?? null,
        droppedEvents: cut.droppedEvents ?? null,
        kept: (cut.kept ?? []).map(findingKey),
        lost: (cut.lost ?? []).map(findingKey),
        extra: (cut.extra ?? []).map(findingKey),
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
