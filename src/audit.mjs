import os from "node:os";
import path from "node:path";
import { AuditError } from "./errors.mjs";
import { discoverSessionFiles, parseTranscriptFile } from "./transcripts/index.mjs";
import { buildEvents } from "./events.mjs";
import { collectDiff, collectRules, commitTimes, filterEventsByWindow, readPrText } from "./repo.mjs";
import { redactEvents } from "./redact.mjs";
import { buildNarrowingError, packRequest } from "./pack.mjs";
import { estimateTokens } from "./tokens.mjs";

const nf = new Intl.NumberFormat("en-US");

function sourceLabel(file, index, isLead) {
  if (isLead) return index === 0 ? "lead" : `lead:${path.basename(file)}`;
  return `subagent:${path.basename(file, path.extname(file))}`;
}

export function collectInputFiles(sessions, { leadOnly = false } = {}) {
  const seen = new Set();
  const files = [];
  sessions.forEach((input, index) => {
    const { lead, children } = discoverSessionFiles(input);
    const add = (file, isLead) => {
      const key = path.resolve(file);
      if (seen.has(key)) return;
      seen.add(key);
      files.push({ path: file, source: sourceLabel(file, index, isLead) });
    };
    add(lead, true);
    if (!leadOnly) for (const child of children) add(child.path, false);
  });
  return files;
}

export async function loadEvents(sessions, options) {
  const inputs = collectInputFiles(sessions, { leadOnly: options.leadOnly });
  const parsed = inputs.map(({ path: file, source }) => ({
    path: file,
    source,
    records: parseTranscriptFile(file, { source }).records,
  }));
  return buildEvents(parsed);
}

export async function loadRepositoryContext(options) {
  const rules = options.repo ? collectRules(options.repo) : { files: [], bytes: 0 };
  const diff = options.repo
    ? await collectDiff({ repoPath: options.repo, base: options.base, head: options.head })
    : { diff: "", files: [], commits: [] };
  const pr = readPrText({ title: options.prTitle, body: options.prBody, file: options.prFile });
  return { rules, diff, pr };
}

export async function applyWindow(events, options) {
  const base = options.window?.base ?? options.base;
  const head = options.window?.head ?? options.head;
  if (!base || !head || !options.repo) return { events, dropped: 0, droppedBytes: 0, undated: 0 };
  const { baseTime, headTime } = await commitTimes({ repoPath: options.repo, base, head });
  return filterEventsByWindow(events, { baseTime, headTime });
}

function printStats(io, { events, stats, redactions, packed, context }) {
  const out = io.stdout;
  const dropped = stats.dropped;
  out.write(
    `Session: ${nf.format(stats.files)} file(s), ${nf.format(stats.events)} events, ` +
      `${nf.format(stats.keptBytes)} of ${nf.format(stats.inputBytes)} bytes kept ` +
      `(dropped ${nf.format(dropped.metadata)} metadata, ${nf.format(dropped.reasoning)} reasoning, ` +
      `${nf.format(dropped.binary)} binary/base64 bytes; ${nf.format(stats.references)} repeated output(s) referenced, ` +
      `${nf.format(stats.referencedBytes)} bytes saved)\n`,
  );
  out.write(
    `Redactions: ${nf.format(redactions.total)}` +
      (redactions.total
        ? ` (${Object.entries(redactions.counts)
            .map(([k, v]) => `${k} ${nf.format(v)}`)
            .join(", ")})`
        : "") +
      "\n",
  );
  out.write(
    `Pack: ${nf.format(packed.estimate)} estimated tokens ` +
      `(${nf.format(packed.includedEvents)} events` +
      (packed.droppedEvents ? `, ${nf.format(packed.droppedEvents)} left out by narrowing` : "") +
      `), limit ${nf.format(context.maxContext)}\n`,
  );
  if (context.rulesBytes) out.write(`Rules: ${nf.format(context.rulesBytes)} bytes from ${context.ruleFiles} file(s)\n`);
  if (context.diffBytes) out.write(`Diff: ${nf.format(context.diffBytes)} bytes over ${context.diffFiles} file(s)\n`);
}

export async function runAudit(options, io) {
  const { events, stats } = await loadEvents(options.sessions, options);
  const context = await loadRepositoryContext(options);
  const windowed = await applyWindow(events, options);
  const redacted = redactEvents(windowed.events, { homeDir: os.homedir() });

  if (!options.dryRun) {
    throw new AuditError("live audit is not implemented yet in this build; use --dry-run");
  }

  const packed = packRequest({
    rules: context.rules.files,
    events: redacted.events,
    diff: context.diff.diff,
    pr: context.pr,
    maxContext: options.maxContext,
  });
  if (packed.overLimit) {
    throw buildNarrowingError({
      estimate: packed.estimate,
      maxContext: options.maxContext,
      outputReserve: 65536,
      events: redacted.events,
    });
  }

  printStats(io, {
    events: redacted.events,
    stats,
    redactions: redacted,
    packed,
    context: {
      maxContext: options.maxContext,
      rulesBytes: context.rules.bytes,
      ruleFiles: context.rules.files.length,
      diffBytes: context.diff.diff.length,
      diffFiles: context.diff.files.length,
    },
  });
  if (windowed.dropped) {
    io.stdout.write(`Window: ${nf.format(windowed.dropped)} event(s) outside the commit window left out\n`);
  }
  return { exitCode: 0, estimate: packed.estimate };
}
