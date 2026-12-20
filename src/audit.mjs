import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { closeSync, fchmodSync, mkdirSync, openSync, statSync, writeFileSync } from "node:fs";
import { AuditError, MISSING_KEY } from "./errors.mjs";
import { detectFormat, discoverSessionFiles, readTranscript } from "./transcripts/index.mjs";
import { buildEvents, narrowBytes, restoreMissingReferences } from "./events.mjs";
import {
  collectDiff,
  collectRules,
  collectRulesAtCommit,
  commitTimes,
  filterEventsByWindow,
  readPrText,
  resolveWindow,
} from "./repo.mjs";
import { addKnownSecrets, redactEvents, redactText } from "./redact.mjs";
import { buildNarrowingError, eventTokenOffset, packRequest, withRepeatedQuestion } from "./pack.mjs";
import { createPacer } from "./pace.mjs";
import { byteLength, estimateTokens } from "./tokens.mjs";
import { callSavant, costOf, DEFAULT_EFFORT, effortLabel, OUTPUT_RESERVE, PRICING } from "./subq.mjs";
import { capFindings, checkEvidence, checkFindings } from "./evidence.mjs";
import { repairAmbiguous } from "./repair.mjs";
import { compareRuns, findingKey } from "./compare.mjs";
import { buildReport, rulesSourceText, sessionBytesLines, sessionSummary } from "./report.mjs";
import { askChoice, askYesNo } from "./interactive.mjs";
import { buildHtml, defaultHtmlPath } from "./html.mjs";
import { oneLineSummary, summaryText, TOKEN_LABELS } from "./summary.mjs";
import { createStyle, cutSize, rulesDiffExceed, rulesDiffNote, shortTokens, widestLabel } from "./terminal.mjs";

const nf = new Intl.NumberFormat("en-US");
/** "1 file", "3 files", "1,234 events". */
const plural = (count, one, many = `${one}s`) => `${nf.format(count)} ${count === 1 ? one : many}`;

// Reports hold redacted excerpts of the session, so only the owner may read
// them. `mode` applies only when the file is created, so an existing file is
// tightened before anything is written to it. A file that cannot be
// tightened (another user's, or on a filesystem without permissions): warn
// and still write it, so a finished audit is never lost over a permission.
function writePrivate(file, data, io) {
  const fd = openSync(file, "w", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
    } catch (error) {
      // EPERM: owned by another user; ENOTSUP and the like: a filesystem
      // without permissions. Either way the content still gets written.
      io?.stderr?.write(`warning: could not make ${file} private (${error?.code ?? error}); check its permissions\n`);
    }
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

function sourceLabel(file, index, isLead) {
  if (isLead) return index === 0 ? "lead" : `lead:${path.basename(file)}`;
  return `subagent:${path.basename(file, path.extname(file))}`;
}

// A session input is a path string or an already-discovered
// { lead, children } run from the local search.
function resolveSessionInput(input) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return { lead: input.lead, children: input.children ?? [] };
  }
  return discoverSessionFiles(input);
}

export function collectInputFiles(sessions, { leadOnly = false } = {}) {
  const seen = new Set();
  const files = [];
  sessions.forEach((input, index) => {
    const { lead, children } = resolveSessionInput(input);
    const add = (file, isLead) => {
      const key = path.resolve(file);
      if (seen.has(key)) return;
      seen.add(key);
      files.push({ path: file, source: sourceLabel(file, index, isLead), isLead });
    };
    add(lead, true);
    if (!leadOnly) for (const child of children) add(child.path, false);
  });
  return files;
}

export async function loadEvents(sessions, options) {
  const inputs = collectInputFiles(sessions, { leadOnly: options.leadOnly });
  const parsed = [];
  const skipped = [];
  let format = null;
  for (const { path: file, source, isLead } of inputs) {
    try {
      const { records, bytes } = readTranscript(file);
      const detected = detectFormat(file, records);
      if (!detected) {
        const error = new Error(`Unrecognized transcript format: ${file}`);
        error.code = "UNRECOGNIZED_TRANSCRIPT";
        throw error;
      }
      format ??= detected.label ?? detected.name;
      parsed.push({ path: file, source, records, bytes });
    } catch (error) {
      // A child session folder can hold storage files such as changes.jsonl.
      // They are not conversation, so skip them; a bad lead file is fatal.
      if (!isLead && error.code === "UNRECOGNIZED_TRANSCRIPT") skipped.push({ path: file, bytes: statSync(file).size });
      else throw error;
    }
  }
  const { events, stats } = buildEvents(parsed);
  // With --lead-only the subagent files are never parsed, but the report still
  // says how much was left out.
  const excluded = [];
  if (options.leadOnly) {
    for (const input of sessions) {
      for (const child of resolveSessionInput(input).children) {
        excluded.push({ path: child.path, bytes: statSync(child.path).size });
      }
    }
  }
  return { events, stats, files: inputs, excluded, skipped, format };
}

// A head that is not in the local repository (a pull request's commits not
// fetched) is a usage error with a hint, not a stack trace.
async function rulesAtHead(repoPath, head) {
  try {
    return await collectRulesAtCommit(repoPath, head);
  } catch (error) {
    throw new AuditError(
      `could not read the rule files at ${head}; fetch the pull request's commits before auditing it (${error.message})`,
      { cause: error },
    );
  }
}

export async function loadRepositoryContext(options) {
  // The rules as they were at the session's head commit when one is known
  // (--head, --pr or the guided flow's inferred head); otherwise the working
  // tree, which may have changed since the session.
  const rules = !options.repo
    ? { files: [], bytes: 0, source: null }
    : options.head
      ? await rulesAtHead(options.repo, options.head)
      : { ...collectRules(options.repo), source: { kind: "working-tree" } };
  const diff = options.repo
    ? await collectDiff({ repoPath: options.repo, base: options.base, head: options.head })
    : { diff: "", files: [], commits: [] };
  const pr = readPrText({ title: options.prTitle, body: options.prBody, file: options.prFile });
  return { rules, diff, pr };
}

// Only --window narrows the transcript. --base/--head describe the diff range
// and must not silently cut the events, so they are deliberately not used here.
export async function applyWindow(events, options) {
  const base = options.window?.base;
  const head = options.window?.head;
  if (!base || !head || !options.repo) return { events, dropped: 0, droppedBytes: 0, undated: 0 };
  const { baseTime, headTime } = await commitTimes({ repoPath: options.repo, base, head });
  return filterEventsByWindow(events, { baseTime, headTime });
}

/** A diff cut at the 8 MiB cap is incomplete, and incomplete input is an error. */
export function assertDiffComplete(diff) {
  if (diff?.truncated) {
    throw new AuditError(
      "the diff is larger than the 8 MiB cap and was cut, so the audit would miss changes. Narrow the range (a smaller --base..--head) and retry.",
    );
  }
  return diff;
}

// After a run these lines follow the summary, dimmed (plain without colour);
// --dry-run prints them as its whole output, undimmed.
function printStats(io, { stats, session, redactions, packed, context, skipped = [], dim = false }) {
  const style = createStyle(io.stdout, io.env);
  const out = { write: (text) => io.stdout.write(dim ? `${style.dim(text.replace(/\n$/, ""))}\n` : text) };
  // Short lines, one fact each, rather than one line the width of the screen.
  out.write(`Session: ${plural(stats.files, "file")}, ${plural(stats.events, "event")}, ${plural(stats.references, "repeated output")} referenced\n`);
  for (const line of sessionBytesLines(session)) out.write(`  ${line}\n`);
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
    `Pack: ${nf.format(packed.estimate)} tokens (${TOKEN_LABELS.request}), ` +
      `${nf.format(packed.includedEvents)} events` +
      (packed.droppedEvents ? `, ${nf.format(packed.droppedEvents)} left out by narrowing` : "") +
      `, limit ${nf.format(context.maxContext)}\n`,
  );
  if (context.rulesBytes) {
    out.write(`Rules: ${nf.format(context.rulesBytes)} bytes from ${plural(context.ruleFiles, "file")}${context.rulesSource ? `, read from the ${rulesSourceText(context.rulesSource)}` : ""}\n`);
  }
  if (context.diffBytes) out.write(`Diff: ${nf.format(context.diffBytes)} bytes over ${plural(context.diffFiles, "file")}\n`);
  if (context.verbose) {
    for (const [key, text] of Object.entries(packed.sections ?? {})) {
      out.write(`  ${key}: ${nf.format(estimateTokens(byteLength(text)))} estimated tokens\n`);
    }
  }
  if (skipped.length) out.write(`Skipped: ${plural(skipped.length, "non-transcript file")}, ${nf.format(skipped.reduce((sum, file) => sum + file.bytes, 0))} bytes, in child session folders\n`);
}

function prText(pr) {
  return [pr?.title, pr?.body].filter(Boolean).join("\n\n");
}

function mergeCounts(target, counts) {
  for (const [key, value] of Object.entries(counts ?? {})) target[key] = (target[key] ?? 0) + value;
  return target;
}

/** Redacts every packed section, not just the events, and counts it all. */
function redactContext(context, homeDir) {
  const counts = {};
  const rules = context.rules.files.map((file) => {
    const result = redactText(file.text, { homeDir });
    mergeCounts(counts, result.counts);
    return { ...file, text: result.text };
  });
  const diff = redactText(context.diff.diff, { homeDir });
  mergeCounts(counts, diff.counts);
  const title = redactText(context.pr.title ?? "", { homeDir });
  mergeCounts(counts, title.counts);
  const body = redactText(context.pr.body ?? "", { homeDir });
  mergeCounts(counts, body.counts);
  return { rules, diff: diff.text, pr: { title: title.text, body: body.text }, counts };
}

/**
 * "1M", "1M and 200K", "1M, 500K and 200K". With each cut's estimated request
 * (`requests`, same order), a cut whose request is much larger than its budget
 * names both: "200K of the session (676K with rules and diff)".
 */
function listBudgets(budgets, requests = []) {
  const labels = budgets.map((budget, index) => cutSize(budget, requests[index]));
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels.join("");
}

/**
 * The calls a run plans: the whole session, then each comparison cut that is
 * smaller than the session (largest first), each `runs` times. A cut at least
 * as large as the transcript is skipped and sends nothing.
 */
export function planCalls({ packed, cuts = [], runs = 1, repair = true }) {
  const sent = cuts.filter((cut) => !cut.skipped);
  const auditCalls = runs * (1 + sent.length);
  const expectedTokens = runs * (packed.estimate + sent.reduce((sum, cut) => sum + cut.pack.estimate, 0));
  return {
    auditCalls,
    // A repair call goes only with an audit call whose quotes were ambiguous,
    // so at most one per audit call. Its size depends on the candidate events
    // (capped only by --max-context), so the figure with repair calls is a
    // rough guide that assumes each is as large as its audit request, and
    // counts input only: not a maximum.
    repairCalls: repair ? auditCalls : 0,
    expectedTokens,
    withRepairTokens: repair ? expectedTokens * 2 : expectedTokens,
    // Each read can be sent up to MAX_ATTEMPTS times when Savant answers
    // without reviewing: the upper bound of audit requests and their input.
    maxAttemptCalls: auditCalls * MAX_ATTEMPTS,
    maxAttemptTokens: expectedTokens * MAX_ATTEMPTS,
    sentBudgets: sent.map((cut) => cut.budget),
    // Each sent cut's estimated request and the part of it that is the rules
    // and the diff, which every request carries whatever the cut's budget.
    sentEstimates: sent.map((cut) => cut.pack.estimate),
    sentRulesDiff: sent.map((cut) => rulesDiffTokens(cut.pack)),
    skippedBudgets: cuts.filter((cut) => cut.skipped).map((cut) => cut.budget),
  };
}

/** The estimated tokens of a packed request's rules and diff. */
export function rulesDiffTokens(pack) {
  return (pack?.rulesTokens ?? 0) + (pack?.diffTokens ?? 0);
}

/**
 * Measured reviewed reads of real sessions (estimated request tokens and
 * wall-clock seconds of the reviewed attempt), from the operator's runs and a
 * live retry on 2026-12-19. Size did not predict the time, so the preview
 * gives their range and does not scale it. Add new measurements here.
 */
export const REVIEWED_READ_TIMES = [
  { tokens: 2_360_000, seconds: 331 },
  { tokens: 2_360_000, seconds: 657 },
  { tokens: 1_490_000, seconds: 384 },
  { tokens: 676_000, seconds: 536 },
];

/**
 * The preview's rough time line for a comparison on a real session, derived
 * from REVIEWED_READ_TIMES. Never shown for the invented demo.
 */
export function readTimeLine(times = REVIEWED_READ_TIMES) {
  if (!times.length) return null;
  const seconds = times.map((time) => time.seconds);
  // One measurement gives one time, to the half minute; several give their
  // range, widened to whole minutes.
  const low = Math.max(1, Math.floor(Math.min(...seconds) / 60));
  const high = Math.max(low, Math.ceil(Math.max(...seconds) / 60));
  const range = times.length === 1 ? `about ${Math.max(0.5, Math.round(seconds[0] / 30) / 2)} minutes` : `about ${low} to ${high} minutes`;
  const sizeNote = times.length > 1 ? ", and size did not predict the time" : "";
  return `Time:   roughly: a reviewed read of a real session has taken ${range}${sizeNote}; a read Savant skips comes back in under a minute and is asked again`;
}

/** The "Requests:" and "Tokens:" lines of the preview, without the indent. */
export function planLines({ plan, runs = 1, estimate, maxContext }) {
  const cuts = plan.sentBudgets.length ? listBudgets(plan.sentBudgets, plan.sentEstimates ?? []) : null;
  let what;
  if (runs > 1) {
    what = cuts
      ? `${nf.format(runs)} runs each of the whole session and the ${plan.sentBudgets.length === 1 ? "cut" : "cuts"} to ${cuts}`
      : `${nf.format(runs)} runs of the whole session`;
  } else {
    what = cuts ? `the whole session, then cut to ${cuts}` : "the whole session";
  }
  const skipped = plan.skippedBudgets.length
    ? `; no cut to ${listBudgets(plan.skippedBudgets)}, the whole session is smaller`
    : "";
  const requests =
    `Requests: ${nf.format(plan.auditCalls)} (${what}${skipped})` +
    (plan.repairCalls ? `, plus up to ${plural(plan.repairCalls, "repair call")}` : "");
  const total =
    `about ${shortTokens(plan.expectedTokens)} across all calls, estimated` +
    (plan.repairCalls ? `; about ${shortTokens(plan.withRepairTokens)} if every call needs a repair call (input only)` : "");
  const one = `${nf.format(estimate)} (${TOKEN_LABELS.request}); limit ${nf.format(maxContext)} per request - fits`;
  const retries =
    `Retries: up to ${MAX_ATTEMPTS} attempts per read if Savant answers without reviewing: ` +
    `up to ${plural(plan.maxAttemptCalls, "audit request")} and up to about ${shortTokens(plan.maxAttemptTokens)} tokens (input only)`;
  // One line per cut whose budget the rules and diff alone exceed: that read
  // cannot show what a context of that size could do. It is still sent.
  const warnings = plan.sentBudgets
    .filter((budget, index) => rulesDiffExceed(budget, plan.sentRulesDiff?.[index]))
    .map((budget) => `Note:   ${rulesDiffNote(budget, plan.sentRulesDiff[plan.sentBudgets.indexOf(budget)])}`);
  return { requests, tokens: [`Tokens: ${total}`, `        ${one}`], retries, warnings };
}

/** Why a run without a terminal and without --yes sent nothing. */
export const NO_TERMINAL_CONSENT =
  "no terminal to ask for consent, so nothing was sent. Re-run with --yes to send this session to Savant, " +
  "or with --dry-run to see what would be sent.";

// A real session is sent only with consent: a typed yes on a terminal, or
// --yes. Without a terminal there is nobody to ask, so a run without --yes
// stops. The invented demo is public-safe and may still run; a dry run sends
// nothing.
function requireConsentWithoutTerminal(options, io) {
  if (options.yes || options.dryRun || io.prompter || options.inventedSession === true) return;
  throw new AuditError(NO_TERMINAL_CONSENT);
}

// What will be sent, before it is sent. Only asked when a prompt can be shown;
// --yes skips it. Without a terminal only the invented demo gets here
// without --yes (requireConsentWithoutTerminal stops every other run).
async function confirmAudit({ options, io, packed, files, context, plan }) {
  if (options.yes) return true;
  if (!io.prompter) {
    requireConsentWithoutTerminal(options, io);
    return true;
  }
  const out = io.stdout;
  const lines = planLines({ plan, runs: options.runs, estimate: packed.estimate, maxContext: options.maxContext });
  out.write(`\nAbout to send to ${options.model} at ${options.baseUrl}:\n`);
  out.write(`  Files:  ${plural(files.length, "transcript file")}\n`);
  out.write(`  Events: ${nf.format(packed.includedEvents)} of ${nf.format(packed.totalEvents)} included\n`);
  out.write(`  Effort: ${effortLabel(options.effort)}\n`);
  out.write(`  ${lines.requests}\n`);
  for (const line of lines.tokens) out.write(`  ${line}\n`);
  out.write(`  ${lines.retries}\n`);
  out.write(
    `  Rules:  ${nf.format(context.rules.bytes)} bytes from ${plural(context.rules.files.length, "file")}` +
      (context.rules.source ? `, read from the ${rulesSourceText(context.rules.source)}` : "") +
      "\n",
  );
  out.write(`  Diff:   ${nf.format(context.diff.diff.length)} bytes over ${plural(context.diff.files.length, "file")}\n`);
  for (const line of lines.warnings ?? []) out.write(`  ${line}\n`);
  // A rough time for a comparison on the person's own session only: the
  // invented demo keeps its own figures.
  if (plan.sentBudgets.length && options.inventedSession !== true) {
    const time = readTimeLine();
    if (time) out.write(`  ${time}\n`);
  }
  // Consent to send. For the person's own session there is no default: only
  // a typed y sends. The invented demo keeps the default yes. Either way an
  // answer within 200 ms of the prompt is discarded as type-ahead.
  return askYesNo(io.prompter, "Continue?", { defaultAnswer: options.inventedSession === true ? true : null, ignoreMs: 200 });
}

// Asked after the summary on a terminal. --open already decided (open it).
// --html only says to write the file, so the question still decides whether
// to open it. --format, --out and --json are scripted output choices and skip
// it as before.
async function askOpenReport({ options, io }) {
  if (!io.prompter || options.open || options.format || options.outGiven || options.jsonPath) return false;
  return askYesNo(io.prompter, "Open the report in your browser?", { defaultAnswer: true });
}

// md, json, both or none. --format and --out/--json answer without a prompt;
// without a terminal the default is none.
async function resolveOutputFormat({ options, io }) {
  if (options.format) return options.format;
  if (options.outGiven) return "both";
  if (options.jsonPath) return "json";
  // Without a terminal, keep the pre-existing behaviour: write both reports.
  if (!io.prompter) return "both";
  return askChoice(
    io.prompter,
    "Save the report as [m]arkdown, [j]son, [b]oth or [n]othing? [n] ",
    [
      { value: "md", keys: ["m", "md", "markdown"] },
      { value: "json", keys: ["j", "json"] },
      { value: "both", keys: ["b", "both"] },
      { value: "none", keys: ["n", "none", "nothing"] },
    ],
    { defaultChoice: "none" },
  );
}

function addUsage(left, right) {
  const sum = { ...left };
  for (const field of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (typeof right?.[field] === "number") sum[field] = (sum[field] ?? 0) + right[field];
  }
  return sum;
}

// findingKey is for comparison semantics. Merging must keep every finding that
// verified in any run, so two findings with the same rule but different cited
// events stay apart.
function mergeKey(finding) {
  // A quote found in the cited command's output counts as citing the output,
  // like a citation of the output itself.
  const evidence = (finding.evidence ?? []).map((item) => item.found_in_output ?? item.event_id).join(",");
  return `${findingKey(finding)}|${evidence}`;
}

function mergeRuns(results, runs) {
  const verified = new Map();
  const unverified = new Map();
  let usage = {};
  let durationMs = 0;
  let findingsDropped = 0;
  for (const result of results) {
    usage = addUsage(usage, result.usage);
    durationMs += result.durationMs;
    findingsDropped += result.findingsDropped;
    for (const item of result.verified) {
      const key = mergeKey(item.finding);
      const existing = verified.get(key);
      if (existing) existing.runCount += 1;
      else verified.set(key, { ...item, runCount: 1 });
    }
    for (const item of result.unverified) {
      const key = `${mergeKey(item.finding)}|unverified`;
      const existing = unverified.get(key);
      if (existing) existing.runCount += 1;
      else unverified.set(key, { ...item, runCount: 1 });
    }
  }
  const counted = (item) => ({
    ...item,
    finding: runs > 1 ? { ...item.finding, run_count: item.runCount } : item.finding,
  });
  return {
    verified: [...verified.values()].map(counted),
    unverified: [...unverified.values()].map(counted),
    usage,
    durationMs,
    findingsDropped,
    model: results[0]?.model,
    responseId: results[0]?.responseId,
  };
}

// progress: an optional callback for each Savant call (start, done, fail);
// arm is null for the whole session or the token budget of a comparison cut.
async function runMany({ packed, options, apiKey, evidenceContext, progress, arm = null, counter, pacer, reads, labelWidth }) {
  const results = [];
  for (let index = 0; index < options.runs; index += 1) {
    const step = { arm, run: index + 1, runs: options.runs, estimate: packed.estimate, ...(labelWidth ? { labelWidth } : {}) };
    let result;
    try {
      result = await runOne({ packed, options, apiKey, evidenceContext, progress, step, counter, pacer });
    } catch (error) {
      // The usage of the runs before, and of the failed read's attempts.
      error.runUsage = results.reduce((usage, done) => addUsage(usage, done.usage), error.readUsage ?? {});
      throw error;
    }
    const label = (arm === null ? "Whole session" : `First ${cutSize(arm, packed.estimate)}`) + (options.runs > 1 ? ` (run ${index + 1} of ${options.runs})` : "");
    reads?.push({ arm: arm === null ? "full" : "cut", budget: arm, label, ...result.read });
    results.push(result);
  }
  // Only reviewed runs count: a run that answered at once every time says
  // nothing about the session, so it adds no findings and is not "none".
  const reviewed = results.filter((result) => result.read.reviewed);
  const merged = mergeRuns(reviewed, options.runs);
  merged.usage = results.reduce((usage, result) => addUsage(usage, result.usage), {});
  merged.durationMs = results.reduce((sum, result) => sum + (result.durationMs ?? 0), 0);
  merged.model ??= results.find((result) => result.model)?.model ?? options.model;
  merged.reviewed = reviewed.length > 0;
  merged.attempts = results.reduce((sum, result) => sum + result.read.attempts.length, 0);
  return merged;
}

/** The command that opens a local file in the browser, per platform. */
export function browserCommand(platform, file) {
  if (platform === "darwin") return { command: "open", args: [file] };
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", file] };
  return { command: "xdg-open", args: [file] };
}

function openHtmlReport(file, io, { platform = process.platform, spawnImpl = spawn } = {}) {
  const { command, args } = browserCommand(platform, file);
  try {
    const child = spawnImpl(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      io.stderr.write(`Could not open the HTML report: ${command} is unavailable. Open it yourself: ${file}\n`);
    });
    child.unref?.();
  } catch {
    io.stderr.write(`Could not open the HTML report: ${command} is unavailable. Open it yourself: ${file}\n`);
  }
}

// Savant often answers a long request almost at once without reviewing it:
// no findings and a few hundred completion tokens, mostly reasoning. Such an
// answer is not "no findings"; the read is asked again, up to MAX_ATTEMPTS in
// all. A reviewed answer with no findings (at or above the threshold below)
// is accepted as it is.
export const MAX_ATTEMPTS = 5;
export const AT_ONCE_COMPLETION_TOKENS = 1000;
// A large request needs a higher bar: on a ~2.3M-token session an answer of
// 1,822 output tokens with no findings was accepted under the 1,000 rule,
// while every reviewed answer there ran to 13K tokens or more.
export const AT_ONCE_LARGE_REQUEST = 500_000;
export const AT_ONCE_COMPLETION_TOKENS_LARGE = 5000;

/** The completion tokens below which an empty answer is no answer, by request size. */
export function atOnceThreshold(estimate) {
  return estimate > AT_ONCE_LARGE_REQUEST ? AT_ONCE_COMPLETION_TOKENS_LARGE : AT_ONCE_COMPLETION_TOKENS;
}

/**
 * True when a reply has no findings and fewer measured completion tokens than
 * the threshold for the request's estimated size: 5,000 over 500K estimated
 * tokens, 1,000 otherwise.
 */
export function answeredAtOnce(reply, estimate = 0) {
  const completion = reply?.usage?.completion_tokens;
  return (reply?.findings?.length ?? 0) === 0 && typeof completion === "number" && completion < atOnceThreshold(estimate);
}

/** What a run says when no attempt at the whole session was reviewed. */
export function notReviewedMessage(attempts, threshold = AT_ONCE_COMPLETION_TOKENS) {
  return (
    `Savant returned without reviewing the session after ${plural(attempts, "attempt")}: each answered at once, with an empty list in under ${nf.format(threshold)} output tokens. ` +
    "This is not a verdict on the session. Running the audit again may work."
  );
}

async function tracked(progress, step, call) {
  progress?.({ phase: "start", ...step });
  try {
    return await call();
  } catch (error) {
    progress?.({ phase: "fail", ...step, error });
    throw error;
  }
}

// `counter.calls` counts the Savant requests made (audit and repair calls,
// failed ones included; the client's automatic retry is not a new call).
async function runOne({
  packed,
  options,
  apiKey,
  evidenceContext,
  progress,
  step = { arm: null, run: 1, runs: 1 },
  counter = { calls: 0 },
  pacer = createPacer(),
}) {
  const beforeSendFor = (current) => (tokens) =>
    pacer.wait(tokens, (ms) => progress?.({ phase: "wait", ...current, seconds: Math.ceil(ms / 1000) }));
  const read = { reviewed: false, atOnceBelow: atOnceThreshold(packed.estimate), attempts: [], repairCalls: 0, repairSkipped: 0, repairFailed: 0, promptTokens: 0, completionTokens: 0, seconds: 0 };
  const count = (usage, seconds) => {
    read.promptTokens += usage?.prompt_tokens ?? 0;
    read.completionTokens += usage?.completion_tokens ?? 0;
    read.seconds += seconds;
  };
  let response = null;
  let auditStep = null;
  let usage = {};
  let durationMs = 0;
  // A retry adds the repeated question (about 150 tokens). When that no
  // longer fits the context limit, the read gets one attempt only, and an
  // answer given at once leaves it not reviewed instead of failing.
  const retryMessages = withRepeatedQuestion(packed.messages);
  const retryEstimate = estimateTokens(retryMessages.reduce((sum, message) => sum + byteLength(String(message.content ?? "")), 0));
  const retryFits = retryEstimate + OUTPUT_RESERVE <= options.maxContext;
  const maxAttempts = retryFits ? MAX_ATTEMPTS : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // The first attempt sends the request exactly as packed; only a retry
    // repeats the question after the events.
    const questionRepeated = attempt > 1;
    const messages = questionRepeated ? retryMessages : packed.messages;
    auditStep = { kind: "audit", ...step, estimate: packed.estimate, attempt, attempts: maxAttempts };
    counter.calls += 1;
    const current = auditStep;
    let reply;
    try {
      reply = await tracked(progress, auditStep, () =>
        callSavant({
          apiKey,
          baseUrl: options.baseUrl,
          model: options.model,
          messages,
          timeoutMs: options.timeoutSeconds * 1000,
          maxTokens: OUTPUT_RESERVE,
          effort: options.effort,
          beforeSend: beforeSendFor(current),
        }),
      );
    } catch (error) {
      // Keep what earlier attempts (and this one, when it was measured) used,
      // so a failed read still counts in the run's totals and cost.
      error.readUsage = addUsage(usage, error?.usage ?? {});
      throw error;
    }
    const seconds = (reply.durationMs ?? 0) / 1000;
    count(reply.usage, seconds);
    usage = addUsage(usage, reply.usage);
    durationMs += reply.durationMs ?? 0;
    const atOnce = answeredAtOnce(reply, packed.estimate);
    read.attempts.push({
      promptTokens: reply.usage?.prompt_tokens ?? null,
      completionTokens: reply.usage?.completion_tokens ?? null,
      seconds,
      findings: reply.findings.length,
      answeredAtOnce: atOnce,
      questionRepeated,
    });
    if (!atOnce) {
      response = reply;
      read.reviewed = true;
      break;
    }
    progress?.({
      phase: attempt < maxAttempts ? "retry" : "unreviewed",
      ...auditStep,
      completionTokens: reply.usage?.completion_tokens,
      ...(retryFits ? {} : { reason: "a retry with the question repeated would not fit the context limit" }),
    });
  }
  if (!read.reviewed) {
    return { model: options.model, usage, durationMs, verified: [], unverified: [], findingsDropped: 0, read };
  }
  const capped = capFindings(response.findings, options.maxFindings);
  const checked = checkFindings(capped.kept, evidenceContext);
  let { verified, unverified } = checked;
  // Findings sent to the repair call are counted there, so the two lines add
  // up to what the summary shows.
  const toRepair = options.repair ? unverified.filter((item) => item.ambiguities?.length > 0).length : 0;
  progress?.({ phase: "done", ...auditStep, findings: verified.length, unverified: unverified.length - toRepair, toRepair });
  if (options.repair && unverified.some((item) => item.ambiguities?.length > 0)) {
    let repair = null;
    const repairStep = { kind: "repair", ...step, estimate: undefined };
    const repairStarted = Date.now();
    try {
      progress?.({ phase: "start", ...repairStep });
      repair = await repairAmbiguous({
      unverified,
      events: evidenceContext.events,
      // The skip check reads its own maxContext; without it, it assumed 4M
      // whatever --max-context said.
      maxContext: options.maxContext,
      callOptions: {
        apiKey,
        baseUrl: options.baseUrl,
        model: options.model,
        timeoutMs: options.timeoutSeconds * 1000,
        effort: options.effort,
        maxContext: options.maxContext,
        beforeSend: beforeSendFor(repairStep),
      },
      });
    } catch (error) {
      progress?.({ phase: "fail", ...repairStep, error });
      // The audit itself succeeded: a failed optional repair leaves the
      // findings unverified instead of discarding the run. Only the items that
      // were sent for repair get the extra reason.
      counter.calls += 1;
      read.repairCalls += 1;
      read.repairFailed += 1;
      count(error?.usage, (Date.now() - repairStarted) / 1000);
      usage = addUsage(usage, error?.usage ?? {});
      unverified = unverified.map((item) =>
        item.ambiguities?.length > 0
          ? { ...item, reasons: [...item.reasons, `repair call failed: ${error.message}`] }
          : item,
      );
    }
    if (repair?.skipped) {
      read.repairSkipped += 1;
      unverified = unverified.map((item) =>
        item.ambiguities?.length > 0
          ? { ...item, reasons: [...item.reasons, `repair not run: ${repair.skipped}`] }
          : item,
      );
    }
    if (repair && !repair.skipped) {
      counter.calls += 1;
      read.repairCalls += 1;
      count(repair.usage, (Date.now() - repairStarted) / 1000);
    }
    if (repair) {
      usage = addUsage(usage, repair.usage);
      const originals = new Set(repair.results.map((result) => result.original));
      unverified = unverified.filter((item) => !originals.has(item));
      const before = verified.length;
      for (const { finding } of repair.results) {
        const rechecked = checkEvidence(finding, evidenceContext);
        (rechecked.verified ? verified : unverified).push(rechecked);
      }
      if (repair.skipped) progress?.({ phase: "skip", ...repairStep, reason: repair.skipped });
      else progress?.({ phase: "done", ...repairStep, repaired: verified.length - before });
    }
  }
  return { ...response, usage, durationMs, verified, unverified, findingsDropped: capped.dropped, read };
}

export async function runAudit(options, io) {
  // A programmatic caller may leave effort out: record and show the level the request uses.
  options = { ...options, effort: options.effort ?? DEFAULT_EFFORT };
  // Before any file is read: a run that may not send stops at once.
  requireConsentWithoutTerminal(options, io);
  // The key this run sends with is redacted wherever it appears, in the
  // request and in every report, whether or not a pattern matches it.
  addKnownSecrets([io.env?.SUBQ_API_KEY]);
  if ((options.base || options.head) && !options.repo) {
    throw new AuditError("--base/--head need --repo: the diff is read from the repository");
  }
  const { events, stats, files, excluded, skipped, format: cli } = await loadEvents(options.sessions, options);

  let base = options.base;
  let head = options.head;
  let prFromGh = null;
  if (options.pr && !options.repo) {
    throw new AuditError("--pr needs --repo so the pull request can be found");
  }
  if (options.pr) {
    const resolved = await resolveWindow({ repoPath: options.repo, pr: options.pr });
    base = resolved.base;
    head = resolved.head;
    prFromGh = resolved.pr;
  }
  const context = await loadRepositoryContext({ ...options, base, head });
  if (prFromGh && !context.pr.title && !context.pr.body) {
    context.pr = { title: prFromGh.title ?? "", body: prFromGh.body ?? "" };
  }
  assertDiffComplete(context.diff);
  const windowed = await applyWindow(events, { ...options, base, head });
  if (windowed.events.length === 0) {
    throw new AuditError(
      "the selected window left no events. Check that --window (or --base/--head) covers the session's timestamps, or drop it.",
    );
  }
  // The window (or --lead-only, across inputs) can cut a reference's original,
  // so restore any kept reference whose target is no longer in the run.
  const restored = restoreMissingReferences(windowed.events, events);
  const homeDir = os.homedir();
  const redacted = redactEvents(restored.events, { homeDir });
  const contextRedacted = redactContext(context, homeDir);
  const redactionCounts = mergeCounts(mergeCounts({}, redacted.counts), contextRedacted.counts);
  // Bytes are counted before redaction: the kept text is the transcript's.
  const session = sessionSummary(
    stats,
    narrowBytes(stats.bytes, {
      keptBytes: restored.events.reduce((sum, event) => sum + Buffer.byteLength(event.text ?? "", "utf8"), 0),
      narrowedBytes: windowed.droppedBytes ?? 0,
    }),
  );
  const redactions = {
    counts: redactionCounts,
    total: Object.values(redactionCounts).reduce((sum, count) => sum + count, 0),
  };
  const narrowingParts = [];
  if (options.window) {
    narrowingParts.push({
      kind: "window",
      range: `${options.window.base}..${options.window.head}`,
      droppedEvents: windowed.dropped ?? 0,
      droppedBytes: windowed.droppedBytes ?? 0,
    });
  }
  if (options.leadOnly) {
    narrowingParts.push({
      kind: "lead-only",
      droppedFiles: excluded.length,
      droppedBytes: excluded.reduce((sum, file) => sum + file.bytes, 0),
    });
  }
  const narrowing =
    narrowingParts.length === 0
      ? null
      : narrowingParts.length === 1
        ? { ...narrowingParts[0], restoredReferences: restored.restored }
        : { kind: "window+lead-only", parts: narrowingParts, restoredReferences: restored.restored };

  const common = {
    rules: contextRedacted.rules,
    diff: contextRedacted.diff,
    pr: contextRedacted.pr,
    maxContext: options.maxContext,
    outputReserve: OUTPUT_RESERVE,
    maxFindings: options.maxFindings,
  };

  const packed = packRequest({ ...common, events: redacted.events });
  if (packed.overLimit) {
    throw buildNarrowingError({
      estimate: packed.estimate,
      maxContext: options.maxContext,
      outputReserve: OUTPUT_RESERVE,
      events: redacted.events,
    });
  }

  if (options.dryRun) {
    printStats(io, {
      stats,
      session,
      redactions,
      packed,
      skipped,
      context: {
        maxContext: options.maxContext,
        rulesBytes: context.rules.bytes,
        ruleFiles: context.rules.files.length,
        rulesSource: context.rules.source,
        diffBytes: context.diff.diff.length,
        diffFiles: context.diff.files.length,
        verbose: options.verbose,
      },
    });
    if (windowed.dropped) {
      io.stdout.write(`Window: ${plural(windowed.dropped, "event")} outside the commit window left out\n`);
    }
    return { exitCode: 0, estimate: packed.estimate };
  }

  const apiKey = io.env.SUBQ_API_KEY;
  if (!apiKey) {
    throw new AuditError(MISSING_KEY);
  }
  // The comparison cuts are packed before the preview, so it can show what
  // each will send; the run reuses these packs.
  const transcriptTokens = estimateTokens(
    redacted.events.reduce((bytes, event) => bytes + Buffer.byteLength(event.text ?? "", "utf8"), 0),
  );
  // Largest cut first, whatever order the flag gives: the 1M cut before the 200K cut.
  const plannedCuts = options.compare
    ? [...options.compareBudgets]
        .sort((a, b) => b - a)
        .map((budget) =>
          budget >= transcriptTokens
            ? { budget, skipped: true }
            : { budget, pack: packRequest({ ...common, events: redacted.events, budget }) },
        )
    : [];
  const plan = planCalls({ packed, cuts: plannedCuts, runs: options.runs, repair: options.repair });
  if (!(await confirmAudit({ options, io, packed, files, context, plan }))) {
    io.stdout.write("Aborted: nothing was sent.\n");
    return { exitCode: 0, aborted: true };
  }

  const started = Date.now();
  const evidenceContext = {
    events: redacted.events,
    rules: contextRedacted.rules,
    diff: contextRedacted.diff,
    prText: prText(contextRedacted.pr),
  };
  const progress = io.onProgress;
  const counter = { calls: 0 };
  // One pacer for the whole run: every audit, retry and repair request.
  const pacer = io.pacer ?? createPacer();
  const reads = [];
  // The widest progress label of the plan (its last run and attempt), so the
  // columns of every progress line line up.
  const labelWidth = Math.max(
    widestLabel({ arm: null, runs: options.runs, estimate: packed.estimate, attempts: MAX_ATTEMPTS }),
    ...plannedCuts
      .filter((cut) => !cut.skipped)
      .map((cut) => widestLabel({ arm: cut.budget, runs: options.runs, estimate: cut.pack.estimate, attempts: MAX_ATTEMPTS })),
  );
  const full = await runMany({ packed, options, apiKey, evidenceContext, progress, counter, pacer, reads, labelWidth });

  const cuts = [];
  if (options.compare) {
    for (const { budget, skipped: cutSkipped, pack: cutPack } of plannedCuts) {
      // Nothing to compare a cut with when the whole session was never
      // reviewed, so the cuts are not sent.
      if (!full.reviewed && !cutSkipped) {
        const reason = "not run: Savant returned without reviewing the whole session";
        progress?.({ phase: "skip", kind: "audit", arm: budget, runs: 1, reason: "the whole session was not reviewed" });
        cuts.push({ budget, error: reason, notRun: true });
        continue;
      }
      if (cutSkipped) {
        progress?.({
          phase: "skip",
          kind: "audit",
          arm: budget,
          runs: 1,
          reason: `the whole session is ${nf.format(transcriptTokens)} estimated tokens`,
        });
        cuts.push({
          budget,
          skipped: `the whole transcript is ${nf.format(transcriptTokens)} estimated tokens`,
          estimate: transcriptTokens,
        });
        continue;
      }
      try {
        const cut = await runMany({
          packed: cutPack,
          options,
          apiKey,
          evidenceContext: { ...evidenceContext, events: redacted.events.slice(0, cutPack.includedEvents) },
          progress,
          arm: budget,
          counter,
          pacer,
          reads,
          labelWidth,
        });
        if (!cut.reviewed) {
          cuts.push({
            budget,
            error: `Savant returned without reviewing the cut read (${plural(cut.attempts, "attempt")} answered at once)`,
            notReviewed: true,
            estimate: cutPack.estimate,
            rulesDiffTokens: rulesDiffTokens(cutPack),
            usage: cut.usage,
          });
          continue;
        }
        // Where the cut stops on the full request's token axis.
        const firstLeftOut = redacted.events[cutPack.includedEvents];
        cuts.push({
          budget,
          endOffset: firstLeftOut ? eventTokenOffset(packed, firstLeftOut.id) : packed.estimate,
          estimate: cutPack.estimate,
          rulesDiffTokens: rulesDiffTokens(cutPack),
          includedEvents: cutPack.includedEvents,
          droppedEvents: cutPack.droppedEvents,
          findings: cut.verified.map((item) => item.finding),
          usage: cut.usage,
        });
      } catch (error) {
        if (error instanceof AuditError && error.exitCode === 2) {
          // A failed cut still used tokens (earlier runs and attempts).
          cuts.push({ budget, error: error.message, ...(error.runUsage ? { usage: error.runUsage } : {}) });
        } else {
          throw error;
        }
      }
    }
  }
  const comparison = compareRuns(full.verified.map((item) => item.finding), cuts, { reviewed: full.reviewed });
  const totalUsage = cuts
    .filter((cut) => cut.usage)
    .reduce((usage, cut) => addUsage(usage, cut.usage), { ...full.usage });

  const durationMs = Date.now() - started;
  const costUSD = costOf(totalUsage);
  const outDir = options.outDir;
  const jsonPath = options.jsonPath ?? path.join(outDir, "audit.json");
  const report = buildReport({
    model: full.model,
    effort: options.effort,
    baseUrl: options.baseUrl,
    contextLimit: options.maxContext,
    source: {
      cli,
      // A display name, never a local path.
      repository: options.repoName ?? (options.repo ? path.basename(path.resolve(options.repo)) : null),
      // The transcript files read, not skipped non-transcript files.
      files: stats.files,
    },
    session: stats,
    sessionSummary: session,
    calls: counter.calls,
    // Whether repair calls were allowed (--no-repair turns them off), so a
    // read without one can say "none needed" only when it could have had one.
    repair: options.repair !== false,
    events: redacted.events,
    eventOffset: (id) => eventTokenOffset(packed, id),
    sessionFiles: files.map((file) => file.path),
    skipped,
    redactions,
    pack: {
      estimate: packed.estimate,
      eventsTokens: packed.eventsTokens,
      rulesTokens: packed.rulesTokens,
      diffTokens: packed.diffTokens,
      prTokens: packed.prTokens,
      instructionsTokens: packed.instructionsTokens,
      includedEvents: packed.includedEvents,
      droppedEvents: packed.droppedEvents,
      totalEvents: packed.totalEvents,
    },
    narrowing,
    usage: full.usage,
    totalUsage,
    durationMs,
    costUSD,
    pricing: PRICING,
    results: { verified: full.verified, unverified: full.unverified },
    comparison,
    maxFindings: options.maxFindings,
    runs: options.runs,
    findingsDropped: full.findingsDropped,
    reads,
    reviewed: full.reviewed,
    rulesSource: context.rules.source ?? null,
    homeDir: os.homedir(),
  });
  const summary = {
    verified: full.verified,
    unverified: full.unverified,
    comparison,
    events: redacted.events,
    packed,
    estimate: packed.estimate,
    usage: totalUsage,
    costUSD,
    durationMs,
    effort: options.effort,
    reviewed: full.reviewed,
    attempts: full.attempts,
  };
  if (options.quiet) io.stdout.write(`${oneLineSummary(summary)}\n`);
  else io.stdout.write(summaryText({ ...summary, stream: io.stdout, env: io.env }));
  if (!options.quiet) {
    // What was read and sent, below the result: reference detail, dimmed.
    io.stdout.write("\n");
    printStats(io, {
      stats,
      session,
      redactions,
      packed,
      skipped,
      context: {
        maxContext: options.maxContext,
        rulesBytes: context.rules.bytes,
        ruleFiles: context.rules.files.length,
        rulesSource: context.rules.source,
        diffBytes: context.diff.diff.length,
        diffFiles: context.diff.files.length,
        verbose: options.verbose,
      },
      dim: true,
    });
  }
  const openAnswer = await askOpenReport({ options, io });
  let htmlPath = null;
  if (options.html || options.open || openAnswer) {
    htmlPath = options.htmlPath ?? defaultHtmlPath();
    mkdirSync(path.dirname(htmlPath), { recursive: true });
    writePrivate(htmlPath, buildHtml({ report: report.json }), io);
    if (options.open || openAnswer) openHtmlReport(htmlPath, io, { spawnImpl: io.spawnImpl });
  }
  const format = await resolveOutputFormat({ options, io });
  const saved = [];
  if (format === "md" || format === "both") {
    mkdirSync(outDir, { recursive: true });
    const markdownPath = path.join(outDir, "audit.md");
    writePrivate(markdownPath, report.markdown, io);
    saved.push(markdownPath);
  }
  if (format === "json" || format === "both") {
    mkdirSync(path.dirname(jsonPath), { recursive: true });
    writePrivate(jsonPath, `${JSON.stringify(report.json, null, 2)}\n`, io);
    saved.push(jsonPath);
  }
  if (saved.length) io.stdout.write(`Report: ${saved.join(" and ")}\n`);
  else if (options.format || options.outGiven || options.jsonPath) io.stdout.write("Report not saved (--format none).\n");
  else if (io.prompter) io.stdout.write("Report not saved.\n");
  else io.stdout.write("Report not saved (no terminal to ask; pass --format or --out).\n");
  if (htmlPath) io.stdout.write(`HTML report: ${htmlPath}\n`);
  if (!full.reviewed) {
    // Not a verdict on the session, so never "no findings". Scripts get exit
    // code 2 and the message on stderr; the guided flow shows it plainly.
    const message = notReviewedMessage(full.attempts, atOnceThreshold(packed.estimate));
    if (options.guided) io.stdout.write(`\n${message}\n`);
    else io.stderr.write(`agent-session-audit: ${message}\n`);
    return { exitCode: 2, notReviewed: true, report: report.json, htmlPath };
  }
  return { exitCode: full.verified.length > 0 ? 1 : 0, report: report.json, htmlPath };
}
