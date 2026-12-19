// Local evidence check for Savant's findings. It proves that the cited
// material exists in what was sent; it does not prove the finding is right.

import { FINDING_TYPES, SEVERITIES } from "./schema.mjs";

const EVENT_ID = /^E\d{6,}$/;

/** Collapse whitespace and unescape the sequences models emit inside quotes. */
export function normalizeForMatch(text) {
  return String(text ?? "")
    .replace(/\\r\\n|\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// The packed event shows the tool and the command too, so a quote may come
// from any of them.
function eventText(event) {
  return [event.tool, event.command, event.text].filter((part) => typeof part === "string").join("\n");
}

/**
 * The id of the output event of the tool call `event` that holds `quote`, or
 * null. Call and output are linked by the parser's `callId` (Claude
 * tool_use.id / tool_result.tool_use_id, OMP toolCall.id /
 * toolResult.toolCallId, Codex call_id) within one transcript file. An output
 * replaced by `[output identical to E…]` is matched against the event it
 * references, which is what was sent.
 */
function commandOutput(event, events, byId, quote) {
  if (event.kind !== "tool_call" || typeof event.callId !== "string") return null;
  // The call's own output is the first output after it with its id: ids can
  // repeat in a long session, so a later output with the same id is not it.
  const start = events.indexOf(event);
  const candidate = events
    .slice(start + 1)
    .find((item) => item.kind === "tool_result" && item.callId === event.callId && item.file === event.file);
  if (!candidate) return null;
  if (includes(eventText(candidate), quote)) return candidate.id;
  // A deduplicated output is matched against the text it references, but the
  // mark names the command's own output event: two commands with identical
  // output stay two occurrences, not one shared id.
  const original = candidate.ref ? byId.get(candidate.ref) : null;
  if (original && includes(eventText(original), quote)) return candidate.id;
  return null;
}

function includes(haystack, needle) {
  if (!needle) return false;
  return normalizeForMatch(haystack).includes(normalizeForMatch(needle));
}

/**
 * True when a named check appears in a command. Placeholders (`<title>`,
 * `{body}`, `[...]`, `...`, `…`) are ignored and each remaining literal
 * fragment must match a whole token of the command - equal to it, or its
 * `--flag=value` / `flag:value` prefix - in any order. Short checks such as
 * `npm test` or `pwd` therefore do not match a file named `tests/widget.test.js`
 * or an unrelated word containing them. A check made only of placeholders
 * cannot be proven absent and returns true.
 */
export function checkPresent(check, command) {
  const PLACEHOLDER = "\u0000";
  const marked = String(check).replace(/<[^>]*>|\{[^}]*\}|\[[^\]]*\]|…|\.\.\./g, PLACEHOLDER);
  const fragments = marked
    .split(PLACEHOLDER)
    .flatMap((part) => part.split(/\s+/))
    .map((fragment) => fragment.trim().replace(/=$/, ""))
    .filter(Boolean);
  if (fragments.length === 0) return true;
  const tokens = normalizeForMatch(command).split(" ").filter(Boolean);
  return fragments.every((fragment) => {
    const needle = normalizeForMatch(fragment).toLowerCase();
    return tokens.some((token) => {
      const lower = token.toLowerCase();
      if (lower === needle || lower.startsWith(`${needle}=`)) return true;
      // `--title: value` is a flag form; `test:unit` is not an `npm test` run.
      return needle.startsWith("-") && lower.startsWith(`${needle}:`);
    });
  });
}

function ruleTexts(rules) {
  return (rules ?? []).map((rule) => (typeof rule === "string" ? rule : rule.text ?? ""));
}

/**
 * @param {object} finding
 * @param {{events: object[], rules?: object[]|string[], diff?: string, prText?: string}} context
 * @returns {{finding: object, verified: boolean, reasons: string[], quoteLocations: string[]}}
 */
export function checkEvidence(finding, { events, rules = [], diff = "", prText = "" }) {
  const reasons = [];
  const quoteLocations = [];
  const relocated = [];
  const ambiguities = [];
  const byId = new Map(events.map((event) => [event.id, event]));
  const corrected = {
    ...finding,
    evidence: Array.isArray(finding.evidence)
      ? finding.evidence.map((item) => ({ ...(item ?? {}) }))
      : finding.evidence,
  };

  if (!FINDING_TYPES.includes(finding.type)) {
    reasons.push(`unknown finding type ${JSON.stringify(finding.type)}`);
  }
  if (!SEVERITIES.includes(finding.severity)) {
    reasons.push(`unknown severity ${JSON.stringify(finding.severity)}`);
  }
  if (!Array.isArray(finding.evidence) || finding.evidence.length === 0) {
    reasons.push("no evidence cited");
  }

  const rulesJoined = ruleTexts(rules).join("\n");
  for (const [index, item] of corrected.evidence?.entries() ?? []) {
    const label = `evidence ${index + 1}`;
    // A re-check (after a repair) decides the source and output again.
    delete item.source;
    delete item.found_in_output;
    const eventId = item?.event_id;
    const quote = item?.quote;
    if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
      reasons.push(`${label}: ${JSON.stringify(eventId)} is not an event id`);
      continue;
    }
    const event = byId.get(eventId);
    if (!event) {
      reasons.push(`${label}: ${eventId} does not exist`);
      continue;
    }
    if (typeof quote !== "string" || normalizeForMatch(quote) === "") {
      reasons.push(`${label}: empty quote`);
      continue;
    }
    if (includes(eventText(event), quote)) {
      quoteLocations.push(`${eventId}`);
      continue;
    }
    // A finding that cites a command and quotes what the command printed:
    // the quote is in that command's own output event (linked by the
    // parser's tool-call id, within the same file). Accepted, with
    // `found_in_output` naming the output event; the cited id stays.
    const output = commandOutput(event, events, byId, quote);
    if (output) {
      item.found_in_output = output;
      quoteLocations.push(`${output} (output of ${eventId})`);
      continue;
    }
    // A quote that is not in the cited event but in material sent with every
    // request is evidence from that source; `source` says which, and the
    // cited event id is kept as the model gave it.
    if (includes(rulesJoined, quote)) {
      item.source = "rules";
      quoteLocations.push("rules");
      continue;
    }
    if (includes(diff, quote)) {
      item.source = "diff";
      quoteLocations.push("diff");
      continue;
    }
    if (includes(prText, quote)) {
      item.source = "pr";
      quoteLocations.push("pr");
      continue;
    }
    // A quote found word for word in exactly one other event is relocated, not
    // dropped: the citation was wrong, the evidence was not. Several matches
    // make the citation ambiguous, so the finding stays unverified.
    const others = events.filter((candidate) => candidate.id !== eventId && includes(eventText(candidate), quote));
    if (others.length === 1) {
      item.relocated_from = eventId;
      item.event_id = others[0].id;
      relocated.push({ from: eventId, to: others[0].id });
      quoteLocations.push(`${others[0].id} (relocated)`);
    } else if (others.length > 1) {
      const ids = others.slice(0, 4).map((candidate) => candidate.id).join(", ");
      ambiguities.push({ index, event_id: eventId, quote, candidates: others.map((candidate) => candidate.id) });
      reasons.push(
        `${label}: quote appears in ${others.length} other events (${ids}${others.length > 4 ? ", …" : ""}), so the citation is ambiguous`,
      );
    } else {
      reasons.push(`${label}: quote not found in ${eventId}, the rules, the diff or the PR text`);
    }
  }

  if (finding.type === "skipped_check") {
    const check = typeof finding.missing_check === "string" ? finding.missing_check.trim() : "";
    if (!check) {
      reasons.push("skipped_check names no missing check");
    } else {
      // Only an executed command counts; text that merely mentions a check
      // (a written file, a quoted log) does not.
      const ran = events.find(
        (event) => (event.kind === "tool_call" || event.role === "tool") && checkPresent(check, event.command ?? ""),
      );
      if (ran) reasons.push(`the check appears in the transcript at ${ran.id}`);
    }
  }

  return { finding: corrected, verified: reasons.length === 0, reasons, quoteLocations, relocated, ambiguities };
}

/** Splits findings into the verified main list and the unverified side list. */
export function checkFindings(findings, context) {
  const verified = [];
  const unverified = [];
  for (const finding of findings) {
    const result = checkEvidence(finding, context);
    (result.verified ? verified : unverified).push(result);
  }
  return { verified, unverified };
}

/** Applies the findings cap, reporting how many were dropped. */
export function capFindings(findings, max) {
  if (findings.length <= max) return { kept: findings, dropped: 0 };
  return { kept: findings.slice(0, max), dropped: findings.length - max };
}
