// One repair call for findings whose quotes match several events. It asks
// Savant for a longer exact quote from one of the candidate events, then the
// caller re-runs the evidence check. It never re-audits the session.

import { callSavant } from "./subq.mjs";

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
      const candidates = ambiguity.candidates;
      for (const id of candidates.slice(0, 20)) {
        const event = eventsById.get(id);
        // The same fields the evidence check searches, not only the text.
        const text = [event?.tool, event?.command, event?.text].filter((part) => typeof part === "string").join("\n");
        const shown = text.slice(0, 8000);
        const cut = text.length > shown.length ? `\n  [truncated: ${shown.length} of ${text.length} characters shown]` : "";
        lines.push(`- ${id}: ${shown}${cut}`);
      }
      if (candidates.length > 20) {
        lines.push(`  [${candidates.length - 20} more candidate events omitted: ${candidates.slice(20).join(", ")}]`);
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
export async function repairAmbiguous({ unverified, events, callOptions }) {
  const eventsById = new Map(events.map((event) => [event.id, event]));
  const { items, messages } = buildRepairMessages({ unverified, eventsById });
  if (items.length === 0) return { results: [], usage: {} };

  const response = await callSavant({
    ...callOptions,
    messages,
    schema: REPAIRS_SCHEMA,
    validate: repairsMalformedReason,
    maxTokens: 4096,
  });

  const results = [];
  for (const repair of response.data.repairs) {
    const item = items[repair.finding_index];
    if (!item || !eventsById.has(repair.event_id)) continue;
    if (repair.quote.trim() === "") continue;
    const target =
      item.ambiguities.find((ambiguity) => repair.quote.includes(ambiguity.quote)) ?? item.ambiguities[0];
    const evidence = item.finding.evidence.map((entry, index) =>
      index === target.index
        ? { ...entry, event_id: repair.event_id, quote: repair.quote, repaired_from: entry.event_id }
        : entry,
    );
    results.push({ original: item, finding: { ...item.finding, evidence } });
  }
  return { results, usage: response.usage };
}
