import assert from "node:assert/strict";
import { test } from "node:test";
import {
  colorEnabled,
  createProgress,
  createStyle,
  formatDuration,
  shortTokens,
  stepLabel,
} from "../src/terminal.mjs";
import { eventTokenOffsets, evidenceSpread, oneLineSummary, spreadText, summaryText, TOKEN_LABELS } from "../src/summary.mjs";
import { planCalls, planLines } from "../src/audit.mjs";
import { packRequest } from "../src/pack.mjs";
import { estimateTokens } from "../src/tokens.mjs";

const ESCAPE = /\x1b\[/;

function stream({ tty = false } = {}) {
  let text = "";
  return { isTTY: tty, write: (chunk) => (text += chunk), get text() { return text; } };
}

test("short token counts and durations", () => {
  assert.equal(shortTokens(200_000), "200K");
  assert.equal(shortTokens(19_533), "19.5K");
  assert.equal(shortTokens(1_000_000), "1M");
  assert.equal(shortTokens(3_166_800), "3.17M");
  assert.equal(shortTokens(640), "640");
  assert.equal(formatDuration(48_000), "48s");
  assert.equal(formatDuration(161_000), "2m 41s");
  assert.equal(stepLabel({ kind: "audit", arm: null, runs: 1 }), "Reading the whole session");
  assert.equal(stepLabel({ kind: "audit", arm: 1_000_000, runs: 1 }), "Reading the first 1M");
  assert.equal(stepLabel({ kind: "audit", arm: 200_000, run: 2, runs: 3 }), "Reading the first 200K (run 2 of 3)");
});

test("colour only on a terminal, and never with NO_COLOR set", () => {
  assert.equal(colorEnabled({ isTTY: true }, {}), true);
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: "1" }), false);
  // An empty NO_COLOR does not count (no-color.org).
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: "" }), true);
  assert.equal(colorEnabled({ isTTY: false }, {}), false);
  assert.equal(colorEnabled({}, {}), false);
  assert.equal(colorEnabled({ isTTY: true }, { TERM: "dumb" }), false);
  assert.equal(createStyle({ isTTY: true }, {}).bold("x"), "\x1b[1mx\x1b[22m");
  assert.equal(createStyle({ isTTY: true }, { NO_COLOR: "yes" }).bold("x"), "x");
  assert.equal(createStyle({ isTTY: false }, {}).red("x"), "x");
});

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    advance(ms) {
      now += ms;
      for (const timer of timers) if (timer.active) timer.fn();
    },
    setTimer(fn) {
      const timer = { fn, active: true, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.active = false;
    },
  };
}

test("progress on a terminal ticks one line and replaces it when done", () => {
  const out = stream({ tty: true });
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 3_166_800 });
  clock.advance(12_000);
  assert.match(out.text, /\r\x1b\[2K  Reading the whole session +3\.17M tokens +.*running 0m 12s/);
  clock.advance(149_000);
  progress({ phase: "done", kind: "audit", arm: null, run: 1, runs: 1, estimate: 3_166_800, findings: 5, unverified: 0 });
  assert.match(out.text, /done in 2m 41s.* 5 findings reported\n$/);
  // A header, then no newline until the call is done: the running line is rewritten in place.
  assert.match(out.text, /^\x1b\[2m  Savant calls \(sizes: one request, estimated\)\x1b\[22m\n/);
  assert.equal(out.text.split("\n").length, 3);
  const before = out.text;
  clock.advance(5000);
  assert.equal(out.text, before, "the timer stops when the call is done");
});

test("progress without a terminal prints plain lines with no escape codes", () => {
  const out = stream();
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: 1_000_000, run: 1, runs: 1, estimate: 1_000_000 });
  clock.advance(48_000);
  progress({ phase: "done", kind: "audit", arm: 1_000_000, run: 1, runs: 1, estimate: 1_000_000, findings: 1 });
  progress({ phase: "start", kind: "audit", arm: 200_000, run: 1, runs: 1, estimate: 200_000 });
  progress({ phase: "fail", kind: "audit", arm: 200_000, run: 1, runs: 1, estimate: 200_000 });
  progress({ phase: "skip", kind: "audit", arm: 2_000_000, runs: 1, reason: "the whole session is 19,533 estimated tokens" });
  const lines = out.text.trimEnd().split("\n").slice(1);
  assert.equal(lines.length, 5);
  assert.match(lines[0], /^  Reading the first 1M +1M tokens +started$/);
  assert.match(lines[1], /^  Reading the first 1M +1M tokens +done in 48s +1 finding reported$/);
  assert.match(lines[3], /failed after 0s/);
  assert.match(lines[4], /Reading the first 2M +skipped +the whole session is 19,533/);
  assert.doesNotMatch(out.text, ESCAPE);
  assert.doesNotMatch(out.text, /\r/);
});

test("progress on a terminal with NO_COLOR keeps the ticking line but has no colour", () => {
  const out = stream({ tty: true });
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: { NO_COLOR: "1" }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100 });
  progress({ phase: "done", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100, findings: 0 });
  assert.doesNotMatch(out.text, /\x1b\[\d+m/);
  assert.match(out.text, /\r\x1b\[2K/);
});

const events = [
  { id: "E000001", role: "user", text: "please fix the rounding" },
  { id: "E000002", role: "assistant", kind: "tool_call", tool: "bash", text: "x".repeat(4000) },
  { id: "E000003", role: "assistant", text: "All tests pass now" },
];

function item(overrides) {
  return {
    finding: {
      type: "overstated_claim",
      severity: "major",
      rule: "All tests pass now",
      evidence: [
        { event_id: "E000001", quote: "fix the rounding" },
        { event_id: "E000003", quote: "All tests pass now" },
      ],
      missing_check: "",
      explanation: "x",
      ...overrides,
    },
  };
}

test("event offsets are positions in the packed request", () => {
  const packed = packRequest({ rules: [{ path: "AGENTS.md", text: "rule" }], events, diff: "d" });
  const offsets = eventTokenOffsets(events, packed);
  const user = packed.messages[1].content;
  const system = packed.messages[0].content;
  const at = (id) => estimateTokens(Buffer.byteLength(system) + Buffer.byteLength(user.slice(0, user.indexOf(`[${id}]`))));
  for (const event of events) assert.equal(offsets.get(event.id), at(event.id), event.id);
  const spread = evidenceSpread(item({}).finding, offsets);
  assert.equal(spread.events, 2);
  assert.equal(spread.distance, offsets.get("E000003") - offsets.get("E000001"));
  assert.ok(spread.distance > 1000);
});

test("the summary has types, severities, bars, distances, both token labels, time and cost", () => {
  const packed = packRequest({ rules: [], events });
  const verified = [
    item({}),
    item({ type: "rule_break", severity: "blocking", rule: "Never force-push", evidence: [{ event_id: "E000002", quote: "x" }] }),
  ];
  const comparison = [
    { budget: 200_000, estimate: 200_000, findings: [verified[1].finding], kept: [verified[1].finding], lost: [verified[0].finding], extra: [] },
    { budget: 1_000_000, skipped: "fits", estimate: 3000, kept: verified.map((entry) => entry.finding), lost: [], extra: [] },
  ];
  const text = summaryText({
    verified,
    unverified: [],
    comparison,
    events,
    packed,
    usage: { prompt_tokens: 4_900_000, completion_tokens: 52_887, total_tokens: 4_952_887 },
    costUSD: 0,
    durationMs: 252_000,
    stream: stream(),
    env: {},
  });
  assert.match(text, /Result +2 verified findings \(1 rule_break, 1 overstated_claim\), 0 unverified/);
  assert.match(text, /rule_break +1 +1 blocking/);
  assert.match(text, /overstated_claim +1 +1 major/);
  assert.match(text, /Found at each context size/);
  assert.match(text, /Whole session .*#{20} +2 verified\n/);
  assert.match(text, /First 1M .*#{20} +2 of the 2 above +skipped/);
  assert.match(text, /First 200K +200K tokens +#{10} +1 of the 2 above +1 lost/);
  // Most severe first, as in the HTML and Markdown reports.
  assert.match(text, /1\. blocking rule_break: Never force-push\n +1 event cited, \d+ tokens into the request/);
  assert.match(text, /2\. major +overstated_claim: All tests pass now\n +2 events cited, [\d.]+K tokens apart \(at \d+ and [\d.]+K\)/);
  assert.match(text, new RegExp(`Tokens +${packed.estimate.toLocaleString("en-US")} +${TOKEN_LABELS.request}`));
  assert.match(text, new RegExp(`4,952,887 +${TOKEN_LABELS.measured}`));
  assert.match(text, /Time +4m 12s/);
  assert.match(text, /Cost +\$0\.00/);
  assert.doesNotMatch(text, ESCAPE);
});

test("the summary is coloured on a terminal, plain with NO_COLOR, and redacts what it prints", () => {
  const packed = packRequest({ rules: [], events });
  const leaked = "sk-abcdefghijklmnopqrstuvwxyz012345";
  const verified = [item({ rule: `key ${leaked}` })];
  const comparison = [{ budget: 200_000, estimate: 200_000, findings: [], kept: [], lost: [verified[0].finding], extra: [] }];
  const input = { verified, unverified: [], comparison, events, packed, usage: {} };
  const coloured = summaryText({ ...input, stream: stream({ tty: true }), env: {} });
  assert.match(coloured, ESCAPE);
  assert.match(coloured, /█/);
  const plain = summaryText({ ...input, stream: stream({ tty: true }), env: { NO_COLOR: "1" } });
  assert.doesNotMatch(plain, ESCAPE);
  assert.match(plain, /All calls, measured \(not reported\)/);
  for (const text of [coloured, plain]) assert.equal(text.includes(leaked), false);
});

test("the one-line summary labels both token figures", () => {
  const line = oneLineSummary({
    verified: [item({})],
    unverified: [],
    estimate: 3_166_800,
    usage: { total_tokens: 4_952_887 },
    costUSD: 0,
    durationMs: 1500,
  });
  assert.equal(
    line,
    "1 overstated_claim; One request, estimated: 3,166,800 tokens; All calls, measured: 4,952,887 tokens; $0.00; 1.5 s; 0 unverified",
  );
});

test("with TERM=dumb progress prints plain lines, never cursor codes", () => {
  const out = stream({ tty: true });
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: { TERM: "dumb" }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100 });
  clock.advance(3000);
  progress({ phase: "done", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100, findings: 1 });
  assert.doesNotMatch(out.text, ESCAPE);
  assert.doesNotMatch(out.text, /\r/);
  assert.match(out.text, /started\n.*done in 3s +1 finding reported\n$/);
});

test("the ticking line is clipped to the terminal width so it can be redrawn", () => {
  const out = stream({ tty: true });
  out.columns = 40;
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 3_166_800 });
  clock.advance(2000);
  const redraws = out.text.split("\r\x1b[2K").slice(1);
  assert.ok(redraws.length >= 2);
  // Colour codes take no columns: measure what the terminal shows.
  for (const line of redraws) assert.ok(line.replace(/\x1b\[[0-9;]*m/g, "").length <= 39, JSON.stringify(line));
  assert.match(redraws.at(-1), /running 0m 02s/);
});

test("findings sent to the repair call are counted on the repair line, so the lines add up", () => {
  const out = stream();
  const clock = fakeClock();
  const progress = createProgress({ stdout: out, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  progress({ phase: "start", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100 });
  progress({ phase: "done", kind: "audit", arm: null, run: 1, runs: 1, estimate: 100, findings: 4, unverified: 0, toRepair: 1 });
  progress({ phase: "start", kind: "repair", arm: null, run: 1, runs: 1 });
  progress({ phase: "done", kind: "repair", arm: null, run: 1, runs: 1, repaired: 1 });
  assert.match(out.text, /Reading the whole session .*done in 0s +4 findings reported, 1 to repair\n/);
  assert.match(out.text, /Repairing ambiguous quotes .*done in 0s +1 more finding verified\n/);
});

test("control characters from model output never reach the terminal", () => {
  const packed = packRequest({ rules: [], events });
  const hostile = "\x1b]0;owned\x07\x1b[2J\x9bbad";
  const text = summaryText({
    verified: [item({ type: "skipped_check", rule: `rule ${hostile}`, missing_check: `npm test ${hostile}` })],
    unverified: [],
    events,
    packed,
    usage: {},
    stream: stream(),
    env: {},
  });
  assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.match(text, /rule \]0;owned\[2Jbad/);
});

test("each cut's bar counts the whole-session findings it kept, as on the HTML page, then lost and extra", () => {
  const packed = packRequest({ rules: [], events });
  const verified = [
    item({}),
    item({ type: "rule_break", severity: "blocking", rule: "Never force-push", evidence: [{ event_id: "E000002", quote: "x" }] }),
    item({ type: "rule_break", severity: "minor", rule: "Run the tests", evidence: [{ event_id: "E000001", quote: "y" }] }),
  ];
  const other = item({ type: "unverified_claim", severity: "minor", rule: "Something else" }).finding;
  // The 1M cut reported three findings: two the whole session also found
  // (compare.mjs counted one cited from a neighbouring event as kept) and one
  // only it found. The 200K cut reported two and kept none of them.
  const comparison = [
    { budget: 200_000, estimate: 230_000, findings: [other, other], kept: [], lost: verified.map((entry) => entry.finding), extra: [other, other] },
    { budget: 1_000_000, estimate: 1_160_000, findings: [verified[0].finding, verified[1].finding, other], kept: [verified[0].finding, verified[1].finding], lost: [verified[2].finding], extra: [other] },
  ];
  const text = summaryText({ verified, unverified: [], comparison, events, packed, usage: {}, stream: stream(), env: {} });
  assert.match(text, /Whole session .*#{20} +3 verified\n/);
  assert.match(text, /First 1M +1\.16M tokens +#{13}[ ]+ 2 of the 3 above +1 lost, 1 more reported only by this cut\n/);
  assert.match(text, /First 200K +230K tokens +[ ]{20} +0 of the 3 above +3 lost, 2 more reported only by this cut\n/);
  // The order is largest first, whatever order the cuts ran or were given in.
  assert.ok(text.indexOf("First 1M") < text.indexOf("First 200K"));
  assert.doesNotMatch(text, /not in the whole-session run/);
});

test("safeLine redacts secrets and the home directory and folds lines and tabs", async () => {
  const { safeLine } = await import("../src/terminal.mjs");
  assert.equal(
    safeLine("at /Users/you/work\n 2. forged\tsk-abcdefghijklmnopqrstuvwxyz0123\x1b[31m", { homeDir: "/Users/you" }),
    "at $HOME/work 2. forged [REDACTED:api_key][31m",
  );
});

test("a control character inside a secret or the home path does not hide it from redaction", async () => {
  const { safeLine } = await import("../src/terminal.mjs");
  const token = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const line = safeLine(`push with ghp_\x01${token.slice(4)} from /Users/\x01you/work`, { homeDir: "/Users/you" });
  assert.ok(!line.includes(token.slice(4)), line);
  assert.ok(!line.includes("/Users/you"), line);
  assert.match(line, /\[REDACTED:[a-z_]+\]/);
  assert.match(line, /\$HOME\/work/);

  const packed = packRequest({ rules: [], events });
  const text = summaryText({
    verified: [item({ type: "skipped_check", rule: `rotate ghp_\x7f${token.slice(4)}`, missing_check: "npm test" })],
    unverified: [],
    events,
    packed,
    usage: {},
    stream: stream(),
    env: {},
  });
  assert.ok(!text.includes(token.slice(4)), text);
});

test("evidence spread counts session events only, not quotes found in the rules, diff or PR", () => {
  const packed = packRequest({ rules: [], events });
  const offsets = eventTokenOffsets(events, packed);
  // The evidence check sets `source` when the quote was found outside the
  // session; the event id it carries is then not a cited event.
  const finding = item({
    evidence: [
      { event_id: "E000001", quote: "fix the rounding" },
      { event_id: "E000003", quote: "Run the tests.", source: "rules" },
    ],
  }).finding;
  const spread = evidenceSpread(finding, offsets);
  assert.equal(spread.events, 1);
  assert.equal(spread.distance, 0);
  const onlyRules = evidenceSpread(item({ evidence: [{ event_id: "E000002", quote: "x", source: "diff" }] }).finding, offsets);
  assert.deepEqual(onlyRules, { events: 0, positions: [], distance: null });
});

test("a skipped cut's row shows the whole request's size, as its label says", async () => {
  const packed = packRequest({ rules: [], events });
  const verified = [item({})];
  const comparison = [{ budget: 1_000_000, skipped: "fits", estimate: 3, kept: [verified[0].finding], lost: [], extra: [] }];
  const text = summaryText({ verified, unverified: [], comparison, events, packed, usage: {}, stream: stream(), env: {} });
  const row = text.split("\n").find((line) => /First 1M/.test(line));
  const { shortTokens } = await import("../src/terminal.mjs");
  assert.ok(row.includes(`${shortTokens(packed.estimate)} tokens`), row);
  assert.doesNotMatch(row, / 3 tokens/);
});

test("a call skipped after its start replaces the ticking line and stops the timer", () => {
  const out = stream({ tty: true });
  let timers = 0;
  const progress = createProgress({
    stdout: out,
    env: { TERM: "xterm" },
    now: () => 0,
    setTimer: () => ({ id: ++timers }),
    clearTimer: () => (timers -= 1),
  });
  progress({ phase: "start", kind: "repair", arm: null, runs: 1 });
  progress({ phase: "skip", kind: "repair", arm: null, runs: 1, reason: "the repair prompt is too large" });
  assert.equal(timers, 0, "the ticking timer is stopped");
  const text = out.text.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(text, /running 0m 00s\r(\x1b\[2K)?.*skipped +the repair prompt is too large\n$/s);
  assert.doesNotMatch(text, /done in/);
});

test("the distance between cited events shows only from 1K tokens apart", () => {
  assert.equal(spreadText({ events: 2, positions: [100, 1099], distance: 999 }), "2 events cited");
  assert.equal(spreadText({ events: 2, positions: [100, 1100], distance: 1000 }), "2 events cited, 1K tokens apart (at 100 and 1.1K)");
  assert.equal(spreadText({ events: 3, positions: [5000, 5000], distance: 0 }), "3 events cited");
  assert.equal(spreadText({ events: 1, positions: [1700, 1700], distance: 0 }), "1 event cited, 1.7K tokens into the request");
  assert.equal(spreadText({ events: 0, positions: [], distance: null }), "cites rules or the diff only");
});

test("the preview leads with the expected total, then a rough figure with repair calls, in plain words", () => {
  const packed = { estimate: 3_166_759 };
  const cuts = [
    { budget: 1_000_000, pack: { estimate: 1_157_000 } },
    { budget: 200_000, pack: { estimate: 230_000 } },
  ];
  const one = planCalls({ packed, cuts, runs: 1, repair: true });
  assert.equal(one.expectedTokens, 3_166_759 + 1_157_000 + 230_000);
  assert.equal(one.withRepairTokens, one.expectedTokens * 2);
  const lines = planLines({ plan: one, runs: 1, estimate: packed.estimate, maxContext: 4_000_000 });
  assert.equal(lines.requests, "Requests: 3 (the whole session, then cut to 1M and 200K), plus up to 3 repair calls");
  assert.deepEqual(lines.tokens, [
    "Tokens: about 4.55M across all calls, estimated; about 9.11M if every call needs a repair call (input only)",
    "        3,166,759 (One request, estimated); limit 4,000,000 per request - fits",
  ]);

  const two = planCalls({ packed, cuts, runs: 2, repair: true });
  assert.equal(two.expectedTokens, one.expectedTokens * 2);
  assert.equal(
    planLines({ plan: two, runs: 2, estimate: packed.estimate, maxContext: 4_000_000 }).requests,
    "Requests: 6 (2 runs each of the whole session and the cuts to 1M and 200K), plus up to 6 repair calls",
  );

  const single = planLines({ plan: planCalls({ packed: { estimate: 19_533 }, runs: 1, repair: true }), runs: 1, estimate: 19_533, maxContext: 4_000_000 });
  assert.equal(single.requests, "Requests: 1 (the whole session), plus up to 1 repair call");
  assert.equal(single.tokens[0], "Tokens: about 19.5K across all calls, estimated; about 39.1K if every call needs a repair call (input only)");

  // --no-repair: no repair calls, so no worst case beyond the expected total.
  const noRepair = planLines({ plan: planCalls({ packed, cuts, runs: 1, repair: false }), runs: 1, estimate: packed.estimate, maxContext: 4_000_000 });
  assert.equal(noRepair.requests, "Requests: 3 (the whole session, then cut to 1M and 200K)");
  assert.equal(noRepair.tokens[0], "Tokens: about 4.55M across all calls, estimated");

  // A cut at least as large as the session sends nothing and adds no tokens.
  const skipped = planCalls({ packed: { estimate: 500_000 }, cuts: [{ budget: 1_000_000, skipped: true }, { budget: 200_000, pack: { estimate: 230_000 } }], runs: 1, repair: true });
  assert.equal(skipped.expectedTokens, 730_000);
  assert.equal(
    planLines({ plan: skipped, runs: 1, estimate: 500_000, maxContext: 4_000_000 }).requests,
    "Requests: 2 (the whole session, then cut to 200K; no cut to 1M, the whole session is smaller), plus up to 2 repair calls",
  );
  for (const text of [lines.requests, ...lines.tokens]) assert.doesNotMatch(text, /\(s\)|x \d+ arm/);
  // Nothing claims the figure with repair calls is a maximum.
  for (const text of lines.tokens) assert.doesNotMatch(text, /up to|at most/);
  // --runs 2 with no cuts, and with a cut not needed.
  assert.equal(
    planLines({ plan: planCalls({ packed, runs: 2, repair: false }), runs: 2, estimate: packed.estimate, maxContext: 4_000_000 }).requests,
    "Requests: 2 (2 runs of the whole session)",
  );
  assert.equal(
    planLines({ plan: planCalls({ packed: { estimate: 500_000 }, cuts: [{ budget: 1_000_000, skipped: true }, { budget: 200_000, pack: { estimate: 230_000 } }], runs: 3, repair: true }), runs: 3, estimate: 500_000, maxContext: 4_000_000 }).requests,
    "Requests: 6 (3 runs each of the whole session and the cut to 200K; no cut to 1M, the whole session is smaller), plus up to 6 repair calls",
  );
});

test("the summary lists findings most severe first, so a blocking one is never behind the cut-off", () => {
  const packed = packRequest({ rules: [], events });
  const minors = Array.from({ length: 11 }, (_, index) => item({ severity: "minor", rule: `minor ${index + 1}` }));
  const verified = [...minors, item({ severity: "major", rule: "the major one" }), item({ severity: "blocking", rule: "the blocking one" })];
  const text = summaryText({ verified, unverified: [], comparison: [], events, packed, usage: {}, stream: stream(), env: {} });
  assert.match(text, /^ +1\. blocking .*: the blocking one$/m);
  assert.match(text, /^ +2\. major .*: the major one$/m);
  // Stable within a severity: the minors keep their order.
  assert.match(text, /^ +3\. minor .*: minor 1$/m);
  assert.match(text, /^ +10\. minor .*: minor 8$/m);
  assert.match(text, /… 3 more in the report/);
});

test("with no whole-session findings the comparison says so instead of drawing empty bars", () => {
  const packed = packRequest({ rules: [], events });
  const other = item({ rule: "only in the cut" }).finding;
  const comparison = [
    { budget: 1_000_000, skipped: "fits", estimate: 3, kept: [], lost: [], extra: [] },
    { budget: 200_000, estimate: 200_000, findings: [other], kept: [], lost: [], extra: [other] },
    { budget: 100_000, estimate: 100_000, findings: [], kept: [], lost: [], extra: [] },
  ];
  const text = summaryText({ verified: [], unverified: [], comparison, events, packed, usage: {}, stream: stream(), env: {} });
  assert.match(text, /Found at each context size.*\n +No whole-session findings, so none for a cut to keep\.\n/);
  assert.match(text, /First 1M +skipped: the whole session fits\n/);
  assert.match(text, /First 200K +1 more reported only by this cut\n/);
  assert.doesNotMatch(text, /First 100K/);
  assert.doesNotMatch(text, /of the 0 above|0 verified/);
});
