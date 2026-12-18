#!/usr/bin/env node
/**
 * Score recall-fixture audits against the fixture's answer key.
 *
 * Usage:
 *   node fixtures/recall/score.mjs <answer-key.json> <audit.json> [<audit.json> ...] [--json]
 *
 * A verified finding matches a plant when it has the plant's type and cites
 * one of the plant's events by id (the answer key lists them; they are the ids
 * the CLI gives the generated session's events). Nothing is matched by text.
 * Evidence found in the rules, the diff or the PR text names no event and
 * matches nothing.
 *
 * Arms: the whole session (findings.verified) and each comparison cut. A cut's
 * findings are the full-run findings it kept (by key; audit.json stores kept
 * findings as the full run's keys, so their citations are the full run's) plus
 * its extra findings. A cut that errored has no result. A cut that was skipped
 * because the session already fits is the full run's result.
 *
 * With several audit.json files (repeated runs against the same fixture) it
 * also prints, per arm, the plants found in each run, the mean and the range.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The plant ids `finding` matches, and the ids whose events it cites with another type. */
export function matchFinding(finding, answerKey) {
  const cited = new Set(
    (finding?.evidence ?? [])
      .filter((item) => !item?.source && typeof item?.event_id === 'string')
      .map((item) => item.event_id),
  );
  const matched = [];
  const otherType = [];
  for (const plant of answerKey.plants) {
    if (!plant.events.some((id) => cited.has(id))) continue;
    if (plant.type === finding.type) matched.push(plant.id);
    else otherType.push(plant.id);
  }
  return { matched, otherType };
}

function scoreFindings(findings, answerKey) {
  const found = new Set();
  const unmatched = [];
  for (const finding of findings) {
    const { matched, otherType } = matchFinding(finding, answerKey);
    for (const id of matched) found.add(id);
    if (matched.length === 0) {
      unmatched.push({
        key: finding.key ?? null,
        type: finding.type,
        rule: finding.rule ?? '',
        events: (finding.evidence ?? []).map((item) => (item.source ? `${item.source}` : item.event_id)),
        ...(otherType.length ? { citesPlantsWithOtherType: otherType } : {}),
      });
    }
  }
  const ids = [...found].sort((a, b) => a - b);
  return { found: ids, count: ids.length, findings: findings.length, unmatched };
}

/**
 * Score one audit.json object. Returns { arms: [{ arm, budget, status, found,
 * count, findings, unmatched }] }; `found` is null for a cut that errored.
 */
export function scoreAudit(answerKey, audit) {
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
    arms.push({ arm, budget: cut.budget, status: cut.skipped ? 'skipped' : 'ran', ...scoreFindings(findings, answerKey) });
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
        const other = item.citesPlantsWithOtherType ? `; cites plant ${item.citesPlantsWithOtherType.join(', ')} with another type` : '';
        lines.push(`    unmatched: ${item.type} ${String(item.rule).slice(0, 80)} [${item.events.join(', ')}]${other}`);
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
  const [keyFile, ...auditFiles] = args.filter((arg) => arg !== '--json');
  if (!keyFile || auditFiles.length === 0) {
    console.error('Usage: node fixtures/recall/score.mjs <answer-key.json> <audit.json> [<audit.json> ...] [--json]');
    process.exit(2);
  }
  try {
    const answerKey = JSON.parse(readFileSync(keyFile, 'utf8'));
    if (!Array.isArray(answerKey.plants)) throw new Error(`${keyFile} is not a recall answer key`);
    const scores = auditFiles.map((file) => scoreAudit(answerKey, JSON.parse(readFileSync(file, 'utf8'))));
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
