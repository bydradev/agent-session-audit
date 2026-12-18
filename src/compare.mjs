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

/** The rule as compared: normalized like the key's. */
function ruleOf(finding) {
  return normalizeForMatch(finding?.rule).slice(0, 200);
}

/** Session event ids a finding cites; quotes from the rules, diff or PR text name none. */
function citedIds(finding) {
  return new Set((finding?.evidence ?? []).filter((item) => !item?.source && item?.event_id).map((item) => item.event_id));
}

/**
 * A cut's finding is the same finding as a full-run one when the keys match,
 * or when both have the same type and rule and cite at least one of the same
 * session events (the model may quote another line of the same break first).
 * Two separate breaks of one rule cite different events and stay distinct.
 */
export const MATCHING_RULE =
  "A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events.";

/**
 * Pairs full-run findings with a cut's findings, one to one: exact keys first,
 * then type, rule and a shared cited event, both in the order given.
 * @returns {{ kept: object[], lost: object[], extra: object[] }}
 */
export function matchFindings(fullFindings, cutFindings) {
  const fullLeft = fullFindings.map((finding) => ({ finding, key: findingKey(finding) }));
  const cutLeft = cutFindings.map((finding) => ({ finding, key: findingKey(finding) }));
  const matched = new Set();
  const take = (accepts) => {
    for (const full of fullLeft) {
      if (matched.has(full)) continue;
      const cut = cutLeft.find((candidate) => !matched.has(candidate) && accepts(full, candidate));
      if (cut) {
        matched.add(full);
        matched.add(cut);
      }
    }
  };
  take((full, cut) => full.key === cut.key);
  take((full, cut) => {
    if (full.finding?.type !== cut.finding?.type || ruleOf(full.finding) !== ruleOf(cut.finding)) return false;
    const ids = citedIds(full.finding);
    return [...citedIds(cut.finding)].some((id) => ids.has(id));
  });
  return {
    kept: fullLeft.filter((full) => matched.has(full)).map((full) => full.finding),
    lost: fullLeft.filter((full) => !matched.has(full)).map((full) => full.finding),
    extra: cutLeft.filter((cut) => !matched.has(cut)).map((cut) => cut.finding),
  };
}

/**
 * @param {object[]} fullFindings verified findings of the full run
 * @param {Array<{ budget: number, findings?: object[], error?: string,
 *   estimate?: number, includedEvents?: number, droppedEvents?: number }>} cuts
 */
export function compareRuns(fullFindings, cuts) {
  return cuts.map((cut) => {
    if (cut.error) {
      return { ...cut, kept: [], lost: fullFindings, extra: [] };
    }
    // The cut was skipped because the whole transcript fits its budget, so its
    // result is the full run's; nothing can be lost.
    if (cut.skipped) {
      return { ...cut, kept: fullFindings, lost: [], extra: [] };
    }
    // kept and lost are full-run findings, so their keys match findings.verified.
    return { ...cut, ...matchFindings(fullFindings, cut.findings ?? []) };
  });
}
