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

/**
 * Session event ids a finding cites; quotes from the rules, diff or PR text
 * name none. A quote found in the cited command's output (`found_in_output`)
 * cites that output event too, so it matches a finding that cites the output
 * directly.
 */
export function citedIds(finding) {
  const ids = new Set();
  for (const item of finding?.evidence ?? []) {
    if (item?.source) continue;
    if (item?.event_id) ids.add(item.event_id);
    if (item?.found_in_output) ids.add(item.found_in_output);
  }
  return ids;
}

/**
 * A cut's finding is the same finding as a full-run one when both have the
 * same type and rule and cite at least one of the same session events (the
 * model may quote another line of the same break first). Two separate breaks
 * of one rule cite different events and stay distinct, even when their first
 * quotes read the same.
 */
export const MATCHING_RULE =
  "A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events.";

/**
 * Keys that tell findings apart within one list: a repeated key gets "#2",
 * "#3" in report order, so two breaks of one rule quoted with the same text
 * stay two findings in the report and the comparison.
 */
export function uniqueKeys(findings, taken = []) {
  // `taken`: keys already in use elsewhere (the full run's, for a cut's extras).
  const used = new Set(taken);
  return findings.map((finding) => {
    const base = findingKey(finding);
    let key = base;
    for (let n = 2; used.has(key); n += 1) key = `${base}#${n}`;
    used.add(key);
    return key;
  });
}

function sharesEvent(a, b) {
  const ids = citedIds(a);
  return [...citedIds(b)].some((id) => ids.has(id));
}

/**
 * The largest one-to-one pairing of the unpaired findings that `accepts`
 * allows (augmenting paths). Full findings are tried in report order and each
 * tries cut findings in report order, so the result is deterministic.
 */
function pairUp(fullLeft, cutLeft, pairs, accepts) {
  const free = fullLeft.filter((full) => !pairs.has(full));
  const open = cutLeft.filter((cut) => !pairs.has(cut));
  const owner = new Map(); // cut -> full, within this pass
  const augment = (full, seen) => {
    for (const cut of open) {
      if (seen.has(cut) || !accepts(full, cut)) continue;
      seen.add(cut);
      if (!owner.has(cut) || augment(owner.get(cut), seen)) {
        owner.set(cut, full);
        return true;
      }
    }
    return false;
  };
  for (const full of free) augment(full, new Set());
  for (const [cut, full] of owner) {
    pairs.set(full, cut);
    pairs.set(cut, full);
  }
}

/**
 * Pairs full-run findings with a cut's findings, one to one, in two passes:
 * the same key first, then the same type and rule. Both need a shared cited
 * session event, unless one of the two cites none (it rests on the rules,
 * diff or PR text only): then the same key is enough.
 * @returns {{ kept: object[], lost: object[], extra: object[] }}
 */
export function matchFindings(fullFindings, cutFindings) {
  const fullLeft = fullFindings.map((finding) => ({ finding, key: findingKey(finding) }));
  const cutLeft = cutFindings.map((finding) => ({ finding, key: findingKey(finding) }));
  const pairs = new Map();
  pairUp(fullLeft, cutLeft, pairs, (full, cut) =>
    full.key === cut.key &&
    (!citedIds(full.finding).size || !citedIds(cut.finding).size || sharesEvent(full.finding, cut.finding)),
  );
  pairUp(fullLeft, cutLeft, pairs, (full, cut) =>
    full.finding?.type === cut.finding?.type &&
    ruleOf(full.finding) === ruleOf(cut.finding) &&
    sharesEvent(full.finding, cut.finding),
  );
  return {
    kept: fullLeft.filter((full) => pairs.has(full)).map((full) => full.finding),
    lost: fullLeft.filter((full) => !pairs.has(full)).map((full) => full.finding),
    extra: cutLeft.filter((cut) => !pairs.has(cut)).map((cut) => cut.finding),
  };
}

/**
 * @param {object[]} fullFindings verified findings of the full run
 * @param {Array<{ budget: number, findings?: object[], error?: string,
 *   estimate?: number, includedEvents?: number, droppedEvents?: number }>} cuts
 */
export function compareRuns(fullFindings, cuts, { reviewed = true } = {}) {
  return cuts.map((cut) => {
    // A cut never reviewed (or never sent) measured nothing: no kept, lost or
    // extra findings, rather than every whole-session finding "lost". A
    // skipped cut is the whole session's result, so when that was never
    // reviewed it measured nothing either.
    if (cut.notReviewed || cut.notRun || (cut.skipped && !reviewed)) {
      return { ...cut, kept: null, lost: null, extra: null };
    }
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
