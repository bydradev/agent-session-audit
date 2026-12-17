// One repair call for findings whose quotes match several events. It asks
// Savant for a longer exact quote from one of the candidate events, then the
// caller re-runs the evidence check. It never re-audits the session.

import { callSavant } from "./subq.mjs";
import { byteLength, estimateTokens } from "./tokens.mjs";

export const REPAIRS_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    repairs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          finding_index: { type: "integer", description: "0-based index of the finding to repair." },
          event_id: { type: "string", description: "The candidate event that holds the evidence." },
          quote: { type: "string", description: "A longer quote copied exactly from that event." },
        },
        required: ["finding_index", "event_id", "quote"],
        additionalProperties: false,
      },
    },
  },
  required: ["repairs"],
  additionalProperties: false,
});

export function repairsMalformedReason(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.repairs)) {
    return "the reply has no `repairs` array";
  }
  for (const [index, repair] of parsed.repairs.entries()) {
    if (!repair || typeof repair !== "object" || Array.isArray(repair)) {
      return `repair ${index + 1} is not an object`;
    }
    if (!Number.isInteger(repair.finding_index)) return `repair ${index + 1} has no finding_index`;
    if (typeof repair.event_id !== "string" || typeof repair.quote !== "string") {
      return `repair ${index + 1} has no event_id or quote`;
    }
  }
  return null;
}

const SYSTEM = `You repair citations in an audit of a coding-agent session.
Each finding below cites an event id, but its quote appears in several events, so the citation cannot be trusted.
For each finding, choose the candidate event that really contains the evidence and copy a LONGER quote exactly, character for character, from that event: one line if possible, no ellipsis, no paraphrase, no added backticks.
Return one repair per finding, with its finding_index as given. If the evidence is not in any candidate, return a repair whose quote is empty.`;

export function buildRepairMessages({ unverified, eventsById }) {
  const items = unverified.filter((item) => item.ambiguities?.length > 0);
  const blocks = items.map((item, index) => {
    const finding = item.finding;
    const lines = [
      `### Finding ${index}`,
      `type: ${finding.type}`,
      `rule: ${finding.rule}`,
      `explanation: ${finding.explanation}`,
    ];
    for (const ambiguity of item.ambiguities) {
      lines.push(`cited event: ${ambiguity.event_id}`, `quote: ${ambiguity.quote}`, "candidate events:");
      for (const id of ambiguity.candidates) {
        const event = eventsById.get(id);
        // The same fields the evidence check searches, not only the text.
        const text = [event?.tool, event?.command, event?.text].filter((part) => typeof part === "string").join("\n");
        lines.push(`- ${id}: ${text}`);
      }
    }
    return lines.join("\n");
  });
  return {
    items,
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: blocks.join("\n\n") },
    ],
  };
}

/**
 * @returns {Promise<{ results: Array<{original: object, finding: object}>, usage: object }>}
 */
export async function repairAmbiguous({
  unverified,
  events,
  callOptions,
  maxContext = 4_000_000,
  outputReserve = 4096,
}) {
  const eventsById = new Map(events.map((event) => [event.id, event]));
  const { items, messages } = buildRepairMessages({ unverified, eventsById });
  if (items.length === 0) return { results: [], usage: {} };

  // The repair prompt is never truncated. If it cannot fit the context, the
  // call does not happen and the caller reports why.
  const estimate = estimateTokens(
    byteLength(messages.map((message) => message.content).join("\n")),
  );
  if (estimate + outputReserve > maxContext) {
    return {
      results: [],
      usage: {},
      skipped: `the repair prompt is ${estimate.toLocaleString("en-US")} estimated tokens, over the ${maxContext.toLocaleString("en-US")} context limit`,
    };
  }

  const response = await callSavant({
    ...callOptions,
    messages,
    schema: REPAIRS_SCHEMA,
    validate: repairsMalformedReason,
    maxTokens: 4096,
  });

  // Several repairs can target one finding: accumulate them on one copy of
  // its evidence instead of replacing it each time.
  const byFinding = new Map();
  for (const repair of response.data.repairs) {
    const item = items[repair.finding_index];
    if (!item || !eventsById.has(repair.event_id)) continue;
    if (repair.quote.trim() === "") continue;
    const target =
      item.ambiguities.find((ambiguity) => repair.quote.includes(ambiguity.quote)) ?? item.ambiguities[0];
    const current = byFinding.get(item) ?? {
      original: item,
      evidence: item.finding.evidence.map((entry) => ({ ...entry })),
    };
    const before = current.evidence[target.index];
    // A repair that changes nothing does not disambiguate anything.
    if (before.event_id === repair.event_id && before.quote === repair.quote) continue;
    current.evidence[target.index] = {
      ...before,
      event_id: repair.event_id,
      quote: repair.quote,
      repaired_from: before.event_id,
    };
    byFinding.set(item, current);
  }
  const results = [...byFinding.values()].map(({ original, evidence }) => ({
    original,
    finding: { ...original.finding, evidence },
  }));
  return { results, usage: response.usage };
}
