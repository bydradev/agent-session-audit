#!/usr/bin/env node
/**
 * Score recall-fixture audits against the fixture's answer key.
 *
 * Usage:
 *   node fixtures/recall/score.mjs <answer-key.json> <audit.json> [<audit.json> ...] [--json]
 *
 * A verified finding matches a plant when it has exactly the plant's type and
 * cites one of the plant's own events by id (answer-key `events`; they are the
 * ids the CLI gives the generated session's events). Nothing is matched by
 * text. Citing only a plant's supporting events (plant 2's later failing test
 * runs) does not credit it, and a finding of another type that cites a
 * plant's events is reported, not credited. Evidence found in the rules, the
 * diff or the PR text names no event and matches nothing.
 *
 * Arms: the whole session (findings.verified) and each comparison cut. A cut's
 * findings are the full-run findings it kept (by key; audit.json stores kept
 * findings as the full run's keys, so their citations are the full run's) plus
 * its extra findings. A cut credits a plant only when the plant's defining
 * event (its claim, or its action) is within the cut, that is its number is at
 * most the cut's includedEvents. A cut that errored has no result. A cut that
 * was skipped because the session already fits is the full run's result.
 *
 * It refuses an audit Savant never reviewed (reviewed: false), an audit of another fixture (its event total differs from the
 * answer key's) and an audit with --runs above 1 (its findings are the union
 * of several runs, not one run).
 *
 * With several audit.json files (repeated runs against the same fixture) it
 * also prints, per arm, the plants found in each run, the mean and the range.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function eventNumber(id) {
  const match = /^E(\d+)$/.exec(String(id ?? ''));
  return match ? Number(match[1]) : null;
}

/**
 * How `finding` relates to the plants. `matched`: plants credited. `otherType`:
 * plants whose own events it cites under another type. `supportingOnly`:
 * plants of its type whose supporting events, and none of whose own events, it
 * cites. `outsideCut`: plants it cites whose defining event is beyond
 * `includedEvents` (only for a cut).
 */
export function matchFinding(finding, answerKey, { includedEvents = null } = {}) {
  // A quote found in the cited command's output (found_in_output) cites that
  // output event as well.
  const cited = new Set(
    (finding?.evidence ?? [])
      .filter((item) => !item?.source)
      .flatMap((item) => [item.event_id, item.found_in_output])
      .filter((id) => typeof id === 'string'),
  );
  const result = { matched: [], otherType: [], supportingOnly: [], outsideCut: [] };
  for (const plant of answerKey.plants) {
    const citesOwn = plant.events.some((id) => cited.has(id));
    const citesSupporting = (plant.supportingEvents ?? []).some((id) => cited.has(id));
    if (!citesOwn && !citesSupporting) continue;
    if (plant.type !== finding.type) {
      result.otherType.push(plant.id);
    } else if (!citesOwn) {
      result.supportingOnly.push(plant.id);
    } else if (includedEvents !== null && !(eventNumber(plant.definingEvent) !== null && eventNumber(plant.definingEvent) <= includedEvents)) {
      result.outsideCut.push(plant.id);
    } else {
      result.matched.push(plant.id);
    }
  }
  return result;
}

function scoreFindings(findings, answerKey, options) {
  const found = new Set();
  const unmatched = [];
  for (const finding of findings) {
    const { matched, otherType, supportingOnly, outsideCut } = matchFinding(finding, answerKey, options);
    for (const id of matched) found.add(id);
    if (matched.length === 0) {
      unmatched.push({
        key: finding.key ?? null,
        type: finding.type,
        rule: finding.rule ?? '',
        events: (finding.evidence ?? []).map((item) => (item.source ? `${item.source}` : item.event_id)),
        ...(otherType.length ? { citesPlantsWithOtherType: otherType } : {}),
        ...(supportingOnly.length ? { citesOnlySupportingOf: supportingOnly } : {}),
        ...(outsideCut.length ? { definingEventOutsideCut: outsideCut } : {}),
      });
    }
  }
  const ids = [...found].sort((a, b) => a - b);
  return { found: ids, count: ids.length, findings: findings.length, unmatched };
}

/** Why this audit cannot be scored against this answer key, or null. */
export function refusal(answerKey, audit) {
  // A key from before plants had a defining event would score cuts by any
  // cited event, crediting a plant whose claim the cut never read.
  const plants = answerKey?.plants ?? [];
  if (!plants.length || plants.some((plant) => !plant.definingEvent || !Array.isArray(plant.supportingEvents))) {
    return 'the answer key has no defining or supporting events per plant: regenerate it with fixtures/recall/generate.mjs';
  }
  const total = audit?.pack?.totalEvents ?? audit?.session?.events;
  if (!Number.isInteger(total)) return 'it has no event total (pack.totalEvents or session.events)';
  if (total !== answerKey.events) {
    return `it has ${total} events and the answer key ${answerKey.events}: it audited another fixture or size`;
  }
  if (audit.reviewed === false) {
    return 'Savant returned without reviewing the session (not reviewed), so there is nothing to score; run the audit again';
  }
  if ((audit.runs ?? 1) > 1) {
    return `it merged ${audit.runs} runs (--runs ${audit.runs}); score single-run audits, one file per run`;
  }
  return null;
}

/**
 * Score one audit.json object. Returns { arms: [{ arm, budget, status, found,
 * count, findings, unmatched }] }; `found` is null for a cut that errored.
 */
export function scoreAudit(answerKey, audit) {
  const refused = refusal(answerKey, audit);
  if (refused) throw new Error(`cannot score this audit: ${refused}`);
  const verified = audit?.findings?.verified ?? [];
  const arms = [{ arm: 'Full transcript', budget: null, status: 'ran', ...scoreFindings(verified, answerKey) }];
  for (const cut of audit?.comparison ?? []) {
    const arm = `Cut to ${formatBudget(cut.budget)} tokens`;
    if (cut.error) {
      arms.push({ arm, budget: cut.budget, status: 'error', error: cut.error, found: null, count: null, findings: null, unmatched: [] });
      continue;
    }
    const kept = new Set(cut.kept ?? []);
    const findings = [...verified.filter((finding) => kept.has(finding.key)), ...(cut.extraFindings ?? [])];
    // A skipped cut is the full run, so nothing in it is beyond the cut.
    const includedEvents = cut.skipped ? null : (cut.includedEvents ?? null);
    if (!cut.skipped && !Number.isInteger(includedEvents)) throw new Error(`cut ${cut.budget} has no includedEvents`);
    arms.push({ arm, budget: cut.budget, status: cut.skipped ? 'skipped' : 'ran', ...scoreFindings(findings, answerKey, { includedEvents }) });
  }
  return { arms };
}

function formatBudget(budget) {
  if (budget >= 1_000_000 && budget % 1_000_000 === 0) return `${budget / 1_000_000}M`;
  if (budget >= 1_000 && budget % 1_000 === 0) return `${budget / 1_000}K`;
  return new Intl.NumberFormat('en-US').format(budget);
}

/** Per arm across runs: the counts, mean and range (errored runs left out). */
export function summarize(scores) {
  const byArm = new Map();
  for (const score of scores) {
    for (const arm of score.arms) {
      if (!byArm.has(arm.arm)) byArm.set(arm.arm, { arm: arm.arm, counts: [], unmatched: 0 });
      const entry = byArm.get(arm.arm);
      entry.counts.push(arm.count);
      entry.unmatched += arm.unmatched.length;
    }
  }
  return [...byArm.values()].map((entry) => {
    const valid = entry.counts.filter((count) => Number.isInteger(count));
    const mean = valid.length ? valid.reduce((sum, count) => sum + count, 0) / valid.length : null;
    return {
      ...entry,
      mean,
      min: valid.length ? Math.min(...valid) : null,
      max: valid.length ? Math.max(...valid) : null,
    };
  });
}

function renderText(files, scores) {
  const lines = [];
  scores.forEach((score, index) => {
    lines.push(`${files[index]}`);
    for (const arm of score.arms) {
      if (arm.status === 'error') {
        lines.push(`  ${arm.arm}: error (${arm.error})`);
        continue;
      }
      const plants = arm.found.length ? arm.found.join(', ') : 'none';
      lines.push(
        `  ${arm.arm}${arm.status === 'skipped' ? ' (skipped: the full run counts)' : ''}: ` +
          `plants ${plants} (${arm.count} of 5); ${arm.findings} verified finding(s), ${arm.unmatched.length} matching no plant`,
      );
      for (const item of arm.unmatched) {
        const notes = [
          item.citesPlantsWithOtherType && `cites plant ${item.citesPlantsWithOtherType.join(', ')} with another type`,
          item.citesOnlySupportingOf && `cites only supporting records of plant ${item.citesOnlySupportingOf.join(', ')}`,
          item.definingEventOutsideCut && `plant ${item.definingEventOutsideCut.join(', ')} is beyond the cut`,
        ].filter(Boolean);
        lines.push(`    unmatched: ${item.type} ${String(item.rule).slice(0, 80)} [${item.events.join(', ')}]${notes.map((note) => `; ${note}`).join('')}`);
      }
    }
  });
  if (scores.length > 1) {
    lines.push('', '| Arm | Plants found per run | Mean | Range | Unmatched verified |', '| --- | --- | ---: | --- | ---: |');
    for (const row of summarize(scores)) {
      const counts = row.counts.map((count) => (count === null ? 'error' : String(count))).join(', ');
      const mean = row.mean === null ? '–' : row.mean.toFixed(1);
      const range = row.min === null ? '–' : `${row.min}–${row.max}`;
      lines.push(`| ${row.arm} | ${counts} | ${mean} | ${range} | ${row.unmatched} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const [keyFile, ...given] = args.filter((arg) => arg !== '--json');
  if (!keyFile || given.length === 0) {
    console.error('Usage: node fixtures/recall/score.mjs <answer-key.json> <audit.json> [<audit.json> ...] [--json]');
    process.exit(2);
  }
  try {
    const answerKey = JSON.parse(readFileSync(keyFile, 'utf8'));
    if (!Array.isArray(answerKey.plants)) throw new Error(`${keyFile} is not a recall answer key`);
    // The same file twice would count one run twice in the mean.
    const seen = new Set();
    const auditFiles = given.filter((file) => {
      const real = realpathSync(file);
      if (seen.has(real)) {
        console.error(`score.mjs: warning: ${file} is given more than once; scoring it once`);
        return false;
      }
      seen.add(real);
      return true;
    });
    const scores = auditFiles.map((file) => {
      try {
        return scoreAudit(answerKey, JSON.parse(readFileSync(file, 'utf8')));
      } catch (error) {
        throw new Error(`${file}: ${error.message}`);
      }
    });
    if (json) {
      const out = { runs: auditFiles.map((file, index) => ({ file, ...scores[index] })) };
      if (scores.length > 1) out.summary = summarize(scores);
      console.log(JSON.stringify(out, null, 2));
    } else {
      process.stdout.write(renderText(auditFiles, scores));
    }
  } catch (error) {
    console.error(`score.mjs: ${error.message}`);
    process.exit(2);
  }
}
