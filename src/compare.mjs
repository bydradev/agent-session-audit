// Comparison mode: re-audit the transcript cut to smaller context budgets
// and list which findings the cut lost. It is the evidence for the
// long-context claim, so it is part of the product, not an extra.

import { normalizeForMatch } from "./evidence.mjs";

/** A stable identity for a finding across runs (event ids stay stable in a prefix cut). */
export function findingKey(finding) {
  const rule = normalizeForMatch(finding?.rule).slice(0, 200);
  // The first quote separates two different violations of the same rule.
  const quote = normalizeForMatch(finding?.evidence?.[0]?.quote ?? "").slice(0, 60);
  if (rule) return `${finding?.type}|${rule}|${quote}`;
  const firstEvent = finding?.evidence?.[0]?.event_id ?? "";
  return `${finding?.type}|${firstEvent}|${normalizeForMatch(finding?.explanation).slice(0, 80)}`;
}

/**
 * @param {object[]} fullFindings verified findings of the full run
 * @param {Array<{ budget: number, findings?: object[], error?: string,
 *   estimate?: number, includedEvents?: number, droppedEvents?: number }>} cuts
 */
export function compareRuns(fullFindings, cuts) {
  const fullKeys = new Set(fullFindings.map(findingKey));
  return cuts.map((cut) => {
    if (cut.error) {
      return { ...cut, kept: [], lost: fullFindings, extra: [] };
    }
    // The cut was skipped because the whole transcript fits its budget, so its
    // result is the full run's; nothing can be lost.
    if (cut.skipped) {
      return { ...cut, kept: fullFindings, lost: [], extra: [] };
    }
    const cutKeys = new Set((cut.findings ?? []).map(findingKey));
    return {
      ...cut,
      kept: fullFindings.filter((finding) => cutKeys.has(findingKey(finding))),
      lost: fullFindings.filter((finding) => !cutKeys.has(findingKey(finding))),
      extra: (cut.findings ?? []).filter((finding) => !fullKeys.has(findingKey(finding))),
    };
  });
}
