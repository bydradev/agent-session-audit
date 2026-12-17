// Self-contained HTML report: one file with inline CSS, no scripts and no
// external assets, so an audit opens offline and can be shared safely.
// Transcripts are untrusted: every value that comes from a transcript, a rule
// file or the model is escaped before it is inserted.

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const nf = new Intl.NumberFormat("en-US");

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape text for HTML text and attribute contexts. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/**
 * Default report path: a fresh private directory (mode 0700) in the OS temp
 * directory, never in the checkout. A fresh directory stops another local user
 * from pre-creating the file or a symlink there.
 */
export function defaultHtmlPath(date = new Date()) {
  const stamp = date.toISOString().replace(/[:.]/g, "-");
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-session-audit-"));
  return path.join(dir, `report-${stamp}.html`);
}

function number(value) {
  if (typeof value === "number" && Number.isFinite(value)) return nf.format(value);
  if (value === undefined || value === null) return "0";
  return escapeHtml(value);
}

function usageText(usage) {
  if (!usage || usage.prompt_tokens === undefined || usage.prompt_tokens === null) {
    return "not reported by the API";
  }
  const prompt = typeof usage.prompt_tokens === "number" ? nf.format(usage.prompt_tokens) : escapeHtml(usage.prompt_tokens);
  const completion =
    typeof usage.completion_tokens === "number" ? nf.format(usage.completion_tokens) : escapeHtml(usage.completion_tokens ?? 0);
  return `${prompt} prompt + ${completion} completion`;
}

function facts(report) {
  const rows = [];
  rows.push(["Generated", report.generatedAt ?? "unknown"]);
  rows.push(["Model", report.model ?? "unknown"]);
  const runsLabel = (report.runs ?? 1) > 1 ? `full arm, ${report.runs} runs` : "full call";
  rows.push([`Tokens (${runsLabel})`, usageText(report.usage)]);
  if (report.totalUsage) rows.push(["Tokens (all calls)", usageText(report.totalUsage)]);
  rows.push(["Cost", `$${(Number(report.costUSD) || 0).toFixed(2)}`]);
  rows.push(["Time", `${((Number(report.durationMs) || 0) / 1000).toFixed(1)} s`]);
  const session = report.session ?? {};
  rows.push([
    "Session",
    `${number(session.files)} transcript file(s), ${number(session.events)} events; ${number(session.keptBytes)} of ` +
      `${number(session.inputBytes)} bytes kept; ${number(session.references)} repeated output(s) referenced ` +
      `(${number(session.referencedBytes)} bytes saved)`,
  ]);
  const redactions = report.redactions ?? {};
  const counts = Object.entries(redactions.counts ?? {})
    .map(([category, count]) => `${category} ${number(count)}`)
    .join(", ");
  rows.push(["Redactions", `${number(redactions.total ?? 0)}${counts ? ` (${counts})` : ""}`]);
  if (report.narrowing) {
    const narrowed = report.narrowing;
    const left =
      narrowed.droppedEvents != null
        ? `${number(narrowed.droppedEvents)} event(s)`
        : `${number(narrowed.droppedFiles ?? 0)} subagent file(s), ${number(narrowed.droppedBytes ?? 0)} bytes`;
    rows.push(["Narrowing", `${narrowed.kind ?? "unknown"}: ${left} left out`]);
  }
  if (report.findingsDropped) rows.push(["Findings cap", `${number(report.findingsDropped)} finding(s) dropped`]);
  if ((report.runs ?? 1) > 1) rows.push(["Runs", `${number(report.runs)} per arm, findings merged`]);

  return `<dl class="facts">${rows
    .map(([label, value]) => `<div class="fact"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`)
    .join("")}</dl>`;
}

function groupByType(findings) {
  const groups = new Map();
  for (const finding of findings ?? []) {
    const type = typeof finding?.type === "string" && finding.type ? finding.type : "unknown";
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(finding);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function severityBadge(severity) {
  const text = String(severity ?? "unknown");
  return `<span class="badge severity-${escapeHtml(text)}">${escapeHtml(text)}</span>`;
}

function eventDetails(item, eventsById) {
  const eventId = String(item?.event_id ?? "unknown");
  const event = eventsById.get(eventId);
  const relocated = item?.relocated_from ? ` (relocated from ${item.relocated_from})` : "";
  const repaired = item?.repaired_from ? ` (repaired from ${item.repaired_from})` : "";
  const summary = event
    ? `Event ${eventId} · ${event.role ?? "unknown"}${event.tool ? ` · ${event.tool}` : ""}${relocated}${repaired}`
    : `Event ${eventId} (not in the events sent)${relocated}${repaired}`;
  const body = event
    ? `<pre class="event-text">${escapeHtml(event.text ?? "")}</pre>`
    : `<p class="missing">This event was not part of the material sent.</p>`;
  return `<details class="event"><summary>${escapeHtml(summary)}</summary>${body}</details>`;
}

function evidenceList(finding, eventsById) {
  const evidence = finding?.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length === 0) {
    return `<p class="missing">No evidence cited.</p>`;
  }
  return `<ul class="evidence">${evidence
    .map(
      (item) =>
        `<li><code class="citation">${escapeHtml(item?.event_id ?? "unknown")}</code>` +
        `<q class="quote">${escapeHtml(item?.quote ?? "")}</q>${eventDetails(item, eventsById)}</li>`,
    )
    .join("")}</ul>`;
}

function findingBody(finding, eventsById) {
  const seen = finding?.run_count > 1 ? ` <span class="seen">seen in ${number(finding.run_count)} runs</span>` : "";
  const missing = finding?.missing_check
    ? `<p class="missing-check"><strong>Missing check:</strong> <code>${escapeHtml(finding.missing_check)}</code></p>`
    : "";
  const why = finding?.explanation ? `<p class="why"><strong>Why:</strong> ${escapeHtml(finding.explanation)}</p>` : "";
  const reasons = Array.isArray(finding?.reasons) && finding.reasons.length
    ? `<p class="reasons"><strong>Why unverified:</strong> ${finding.reasons.map((reason) => escapeHtml(reason)).join("; ")}</p>`
    : "";
  return (
    `<p class="rule"><strong>Rule or claim:</strong> <q>${escapeHtml(finding?.rule ?? "")}</q></p>` +
    `<div class="evidence-block"><strong>Evidence:</strong>${evidenceList(finding, eventsById)}</div>` +
    missing +
    why +
    reasons +
    seen
  );
}

function renderGroups(findings, eventsById, { idPrefix }) {
  const groups = groupByType(findings);
  if (groups.length === 0) return `<p class="empty">None.</p>`;
  return groups
    .map(
      ([type, list]) =>
        `<section class="group" id="${escapeHtml(idPrefix)}-${escapeHtml(type)}" data-type="${escapeHtml(type)}">` +
        `<h3>${escapeHtml(type)} <span class="count">${number(list.length)}</span></h3>` +
        list
          .map(
            (finding) =>
              `<article class="finding">` +
              `<h4>${severityBadge(finding?.severity)}${finding?.run_count > 1 ? ` <span class="seen">seen in ${number(finding.run_count)} runs</span>` : ""}</h4>` +
              findingBody(finding, eventsById) +
              `</article>`,
          )
          .join("") +
        `</section>`,
    )
    .join("");
}

function summaryTable(verified, unverified) {
  const verifiedCounts = new Map(groupByType(verified).map(([type, list]) => [type, list.length]));
  const unverifiedCounts = new Map(groupByType(unverified).map(([type, list]) => [type, list.length]));
  const types = [...new Set([...verifiedCounts.keys(), ...unverifiedCounts.keys()])].sort();
  const rows = types
    .map(
      (type) =>
        `<tr><td>${escapeHtml(type)}</td><td>${number(verifiedCounts.get(type) ?? 0)}</td><td>${number(unverifiedCounts.get(type) ?? 0)}</td></tr>`,
    )
    .join("");
  return (
    `<table class="summary"><thead><tr><th>Type</th><th>Verified</th><th>Unverified</th></tr></thead>` +
    `<tbody>${rows || `<tr><td>(none)</td><td>0</td><td>0</td></tr>`}</tbody></table>`
  );
}

function comparisonSection(comparison) {
  if (!Array.isArray(comparison) || comparison.length === 0) return "";
  const rows = comparison
    .map((cut) => {
      const state = cut.error ? "error" : cut.skipped ? "skipped" : "";
      return (
        `<tr><td>${number(cut.budget)}</td>` +
        `<td>${escapeHtml(state || number(cut.estimate ?? 0))}</td>` +
        `<td>${escapeHtml(state ? "–" : number(cut.includedEvents ?? 0))}</td>` +
        `<td>${number(cut.kept?.length ?? 0)}</td>` +
        `<td>${number(cut.lost?.length ?? 0)}</td>` +
        `<td>${number(cut.extra?.length ?? 0)}</td></tr>`
      );
    })
    .join("");
  const notes = comparison
    .map((cut) => {
      if (cut.error) return `<li>${number(cut.budget)}: the cut run failed: ${escapeHtml(cut.error)}</li>`;
      if (cut.skipped) return `<li>${number(cut.budget)}: skipped, ${escapeHtml(cut.skipped)}</li>`;
      const lost = cut.lost?.length
        ? `<li>${number(cut.budget)} lost: ${cut.lost.map((key) => `<code>${escapeHtml(key)}</code>`).join("; ")}</li>`
        : `<li>${number(cut.budget)}: no verified finding lost.</li>`;
      const extra = cut.extra?.length
        ? `<li>${number(cut.budget)} extra: ${cut.extra.map((key) => `<code>${escapeHtml(key)}</code>`).join("; ")}</li>`
        : "";
      return lost + extra;
    })
    .join("");
  return (
    `<section id="comparison"><h2>Comparison</h2>` +
    `<p>The same audit with the transcript cut to a smaller context budget, showing what a small-context run loses.</p>` +
    `<table class="comparison"><thead><tr><th>Budget (tokens)</th><th>Estimated</th><th>Events kept</th>` +
    `<th>Findings kept</th><th>Lost</th><th>Extra</th></tr></thead><tbody>${rows}</tbody></table>` +
    `<ul class="comparison-notes">${notes}</ul></section>`
  );
}

const STYLE = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1f2328; --muted: #59636e; --line: #d1d9e0; --panel: #f6f8fa; --accent: #0969da; --blocking: #cf222e; --major: #bc4c00; --minor: #9a6700; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --fg: #e6edf3; --muted: #9198a1; --line: #30363d; --panel: #161b22; --accent: #4493f8; --blocking: #ff7b72; --major: #f0883e; --minor: #d29922; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
main, header { max-width: 1080px; margin: 0 auto; padding: 24px; }
header { border-bottom: 1px solid var(--line); padding-bottom: 16px; }
h1 { margin: 0 0 12px; font-size: 1.7rem; }
h2 { margin-top: 40px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
h3 { margin: 28px 0 8px; font-size: 1.15rem; }
h4 { margin: 0 0 8px; font-weight: 500; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 8px 24px; margin: 0; }
.fact { border-left: 3px solid var(--line); padding-left: 10px; }
.fact dt { color: var(--muted); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; }
.fact dd { margin: 2px 0 0; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; }
th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--panel); }
td:not(:first-child), th:not(:first-child) { text-align: right; }
.summary td:first-child { text-align: left; }
.group { margin-top: 20px; }
.count { color: var(--muted); font-weight: normal; }
.finding { border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; margin: 10px 0; background: var(--panel); }
.badge { display: inline-block; border-radius: 999px; padding: 1px 10px; font-size: 0.8rem; font-weight: 600; color: #ffffff; background: var(--muted); }
.severity-blocking { background: var(--blocking); }
.severity-major { background: var(--major); }
.severity-minor { background: var(--minor); }
.rule q, .quote { font-style: italic; }
.quote { margin-left: 8px; }
.evidence { list-style: none; padding-left: 0; margin: 8px 0; }
.evidence li { border-top: 1px solid var(--line); padding: 8px 0; }
.citation { font-weight: 600; }
details.event { margin-top: 6px; }
details.event summary { cursor: pointer; color: var(--accent); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 10px; max-height: 32em; overflow: auto; font-size: 0.85rem; }
.missing, .empty { color: var(--muted); }
.seen { color: var(--muted); font-size: 0.85rem; }
.note { color: var(--muted); }
`.trim();

/**
 * Build one self-contained HTML page from the JSON report and the events that
 * were sent. No network access and no external assets are referenced.
 * @param {{ report: object, events?: object[], generatedAt?: string }} input
 * @returns {string}
 */
export function buildHtml({ report, events = [], generatedAt } = {}) {
  const data = report ?? {};
  const generated = generatedAt ?? data.generatedAt ?? new Date().toISOString();
  const eventsById = new Map((events ?? []).filter((event) => event?.id).map((event) => [event.id, event]));
  const verified = Array.isArray(data.findings?.verified) ? data.findings.verified : [];
  const unverified = Array.isArray(data.findings?.unverified) ? data.findings.unverified : [];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent session audit</title>
<style>
${STYLE}
</style>
</head>
<body>
<header>
<h1>Agent session audit</h1>
${facts({ ...data, generatedAt: generated })}
</header>
<main>
<section id="findings">
<h2>Findings</h2>
${summaryTable(verified, unverified)}
${renderGroups(verified, eventsById, { idPrefix: "group" })}
</section>
<section id="unverified">
<h2>Unverified findings</h2>
<p class="note">These failed the local evidence check and are kept out of the main list. The check proves the evidence exists, not that a finding is right.</p>
${renderGroups(unverified, eventsById, { idPrefix: "unverified" })}
</section>
${comparisonSection(data.comparison)}
<section id="not-proven">
<h2>What this does not prove</h2>
<ul>
<li>The evidence check proves the cited event exists and the quote appears there; it does not prove the finding is correct.</li>
<li>A finding the model missed is invisible here: this measures what was reported, not everything wrong in the session.</li>
<li>The token estimate is bytes / 4 with a margin; the API's usage figures are the measured ones.</li>
</ul>
</section>
</main>
</body>
</html>
`;
}
