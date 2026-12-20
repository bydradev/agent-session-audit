# Design

`agent-session-audit` reads one or more coding-agent session transcripts,
the repository's agent rules and the final diff, packs them into one request,
and asks SubQ Savant to report where the agent broke a rule or claimed
something its transcript does not support. Every finding is then checked
locally against the material that was sent.

## Pipeline

```text
session files ──parse──> numbered events ──redact──> safe events
                                                       │
repository rules ───────────────────────────────────────┤
PR title/body ──────────────────────────────────────────┤──pack──> one request ──> Savant
git diff base...head ───────────────────────────────────┘                             │
                                                                                     v
                                                                          structured findings
                                                                                     │
                                                                          evidence check (local)
                                                                                     │
                                                                              verified / unverified
                                                                                     │
                                                                              Markdown + JSON report
```

## Event model

Each transcript record that is conversation becomes one event, numbered in
input order: `E000001`, `E000002`, … across every file of the run (the lead
session first, then its subagent sessions in path order).

```js
{
  id: "E000123",
  role: "user" | "assistant" | "tool" | "developer" | "system",
  kind: "text" | "tool_call" | "tool_result",
  tool: "bash",              // tool_call and tool_result only
  command: "npm test",       // best-effort: the command / path a tool call ran
  text: "…",                 // the full text, arguments or output
  timestamp: "2026-12-16T…",  // when the record has one
  source: "lead",            // or "subagent:<name>"
  file: "…",                 // transcript file, relative to the input root
  ref: "E000045",            // set when an identical output was replaced by a reference
  callId: "toolu_…"          // internal: links a tool call to its output; never sent
}
```

### What is kept and what is dropped

Kept: user, developer and assistant text, tool calls (name and arguments)
and tool results (full output).

Dropped, and counted by category:

- storage metadata records (`session`, `session_init`, `custom`,
  `custom_message`, `model_usage`, `model_change`, `thinking_level_change`,
  `title`, `title_change`, `change`, `compaction`);
- encrypted or private reasoning (assistant `thinking` and Claude Code
  `redacted_thinking` blocks, Codex `reasoning` items and reasoning display
  events, and the `reasoning` items of OMP's `providerPayload`);
- binary and base64 payloads (non-text content blocks, including images in a
  Codex tool output array, and `data:…;base64,` bodies inside text, counted
  net of the `[base64 data dropped]` marker that replaces them);
- tool result details: the structured copy of a tool result a CLI keeps for
  its own display (OMP `message.details`: execution traces, an edit's old and
  new text, diffs; Claude Code's record-level `toolUseResult`; Codex
  `event_msg` records for a finished command, patch, MCP call or web search,
  such as `item_completed` with a `CommandExecution` item and its
  `aggregated_output`). The tool output itself is in the message content and
  is kept. Codex's display copies of user and agent messages stay storage
  metadata;
- provider replay copies: the rest of OMP's `message.providerPayload`, the
  provider's second copy of the turn's text and tool calls.

An output byte-for-byte identical to an earlier event's output is replaced by
`[output identical to E000045]`. The reference is an event, not a copy, so the
report can say how many bytes that saved. Tool outputs are the only deduped
text; a repeated user or assistant message stays as written.

The parser reports the event count, the referenced count and where every
byte of the transcript files went.

### Byte accounting

`bytesTotal` is the UTF-8 size of the transcript files as read (decompressed
for `.jsonl.zst`). It splits into parts that add up to it exactly:

| Field | What it counts |
| --- | --- |
| `bytesKept` | the text of the events that are sent, before redaction (it includes the short `[output identical to …]` and `[base64 data dropped]` markers) |
| `bytesStructure` | everything else in conversation records: JSON syntax and escaping, field names, ids, timestamps, roles, model names, usage counters, line breaks. It is the remainder |
| `bytesToolDetails` | tool result details (see above) |
| `bytesProviderCopy` | provider replay copies (see above) |
| `bytesMetadata` | storage metadata records |
| `bytesReasoning` | private reasoning |
| `bytesBinary` | binary and base64 payloads |
| `bytesRepeated` | outputs replaced by a reference to an identical earlier output, less the reference text that replaces them |
| `bytesNarrowed` | event text that `--window` left out |
| `bytesOvercounted` | by how much the named parts exceed the total; 0 in a correct run |

At runtime no part is ever negative: if the named parts exceed the total (a
counting bug), `bytesStructure` is 0 and `bytesOvercounted` says by how much,
and the terminal, the Markdown and the page show it instead of hiding it.
The tests check, for every transcript fixture of every format, that the parts
add up to the file size exactly and that `bytesOvercounted` is 0; the runtime
does not prove that for an unseen transcript, it only reports it.

Files `--lead-only` never read and non-transcript files skipped in a child
folder are not part of `bytesTotal`; the narrowing and the skipped list report
them. Before this accounting the summary listed only metadata, reasoning and
binary bytes, so most of an OMP session went unexplained: the tool result
details are often the largest part of the file, followed by the record
structure and the provider replay copies (whose encrypted reasoning is now
counted as reasoning).

### Transcript formats

`src/transcripts/omp.mjs` implements the OMP format: JSONL under
`$HOME/.omp/agent/sessions/<escaped-cwd>/<timestamp>_<id>.jsonl`, with child
sessions in a directory of the parent's session id and `parentSession`
pointing at the parent file. A format module exports
`{ name, label, detect(filePath, records), parseRecord(record, context),
droppedForRecord(record), metadata(records) }`.
`src/transcripts/index.mjs` reads each file's records, picks the first module
whose `detect` accepts them and calls its `parseRecord` for each record, so more CLIs can be added without touching the pipeline.

`src/transcripts/claude.mjs` implements Claude Code's format:
`$HOME/.claude/projects/<escaped-cwd>/<session-id>.jsonl`, with subagent
transcripts under `<session-id>/subagents/` and, in older versions,
sidechain records inside the lead file. A file counts as a sidechain only
when all of its conversation records are sidechains; children are linked by
`sessionId`/`parentUuid` and the subagents directory, whose session id is
validated like the OMP one. Claude tool-result blocks carry only a
`tool_use_id`, not a tool name, so those events have no `tool` field.

Current session files no longer start with the record that identifies them:
Claude Code opens with `mode`, `permission-mode`, `session-owner` and
`atis-latch` records, and OMP with a `title` record before its `session`
record. Listing and child discovery (`headerEntries`, `readHeaderRecords` in
`src/transcripts/index.mjs`) therefore read records from the start of each
file until a format's `detect` accepts them, at most 256 records or 8 MiB,
and take the session id from whichever of those records carries it; a line
cut at the limit or a malformed line ends the read. The listing's cwd comes
the same way (64 records or 2 MiB, then a search for the `cwd` field in the
first 64 KiB when the first conversation record is longer). These leading
records are storage metadata: they are dropped and counted, so the
`session-owner` account and organization ids are never sent. OMP keeps a
lead's children in a directory named after the session id or, in current
versions, after the lead file without `.jsonl` (`<timestamp>_<id>/`); both are
searched; a directory name taken from the file name that is not a safe path
segment (for example one with a space) is skipped, not an error. Every
`.jsonl` there is a child: `__advisor.jsonl` is an OMP
transcript and is read, and `changes.jsonl` is a storage file that the audit
skips and reports as skipped.

Parsers also set an internal `callId` on tool-call and tool-result events
(Claude Code `tool_use.id` / `tool_result.tool_use_id`, OMP `toolCall.id` /
`toolResult.toolCallId`, on the block or, when the output is a text block of a
`toolResult` message, on the message; Codex `call_id`) for the evidence check. It is never
packed or reported: the request text is the same with or without it.

## Redaction

Before anything leaves the machine, `src/redact.mjs` replaces:

- API keys and tokens (`api_key`): `sk-…`, `oc_sk_…`, GitHub `gh[pousr]_…`
  and `github_pat_…`, AWS `AKIA…`, Slack `xox[baprs]-…`, Google `AIza…`,
  Stripe `(sk|rk|pk)_(live|test)_…`, npm `npm_` plus 36 characters, and
  Google OAuth `ya29.…`, `1//0…` and `GOCSPX-…`, and the literal value of the
  run's `SUBQ_API_KEY` of 8 or more characters (added by `runAudit` with
  `addKnownSecrets` to a set that only grows, so overlapping runs keep each
  key; the request and every report drop it whatever its shape, in the raw
  text and again in each decoded JSON string, so `\u` escapes do not hide it). A value an
  earlier rule redacted only in part is redacted whole when anything is left
  beside its markers other than escapes, spaces and closing punctuation after
  it (a sentence's `.`, a `\` escaping a quote), which stays as it is;
- JWTs (`eyJ…`, `jwt`), `Authorization: Bearer …` headers (`bearer`) and PEM
  private-key blocks (`private_key`);
- Slack webhook URLs (`webhook`);
- the password in `scheme://user:password@host`, the user possibly empty
  (`url_password`); digits then `?` or `#` after a host-like name are a port
  and a query, not a password;
- the value assigned to a name ending in PASSWORD, PASSWD, PASSPHRASE, SECRET,
  SECRET_KEY, SECRET_KEY_BASE, TOKEN, API_KEY, ACCESS_KEY or PRIVATE_KEY
  (`secret_value`), in any case, in three forms:
  env `NAME=value` (no spaces; also `?token=…` in a URL), JSON `"name": "value"` (also
  escaped inside a JSON string) and YAML `name: value` at the start of a line
  (a diff's `+` or `-` may lead it),
  plus the AWS credentials file's `aws_secret_access_key = …`, the value of a
  secret flag (`--password=VALUE`, `--password VALUE`, `--token`, `--api-key`,
  `--client-secret`…; with a space, an unquoted letters-only value is prose)
  and the password of `curl -u user:password` (or `-uuser:password`) inside a
  curl command (one forward scan, each character once, tracks whether the
  current command began with `curl`; a command ends at an unescaped newline
  or at `|`, `;` or `&` outside quotes). A diff's `+` or `-` may lead any of
  these. A value is kept
  when it is shorter than 6 characters, a reference (`$NAME`, `${…}`, `$(…)`,
  `%NAME%`, `{{ … }}`, `process.env…`), a placeholder (`<…>`, `***`,
  `password`, `changeme`), or looks like code (a whole call or one cut short
  by a quote, a dotted name, a trailing `,` or `;`, a comparison, `{name}`, a
  type such as `Option<String>`, an unquoted bare word in YAML, or a bare
  identifier after a lower- or mixed-case name, read as a keyword argument). `name = value` is
  not matched: in a transcript it is mostly code. Inside a JSON string a
  newline is `\n` and a quote `\"` (tool-call arguments are
  `JSON.stringify(args)`, and tool output is often JSON or JSON lines), so
  each JSON string literal holding an escape is decoded, redacted as text of
  its own (recursively, up to 16 levels of JSON in strings) and encoded again
  in place only when that changed it; everything else in the text keeps its
  bytes (inside a changed literal, `JSON.stringify` may write other escapes
  differently, such as `\u00e9` as `é`). Literals pair from the first quote
  on a line, so an odd quote earlier in a line, or a line cut off inside a
  string, leaves the rest of that line to the plain rules; the scan is one
  pass, skipping to the next line when a literal does not close;
- secret header values anywhere in a line (`header`): `X-…-Key`/`-Token`/
  `-Secret`/`-Password`, `…Api-Key`, `…Auth-Token`, `…Private-Token` and
  similar, and `Authorization`/`Proxy-Authorization` with any scheme but
  Bearer, keeping the scheme word; a quote or backtick may open the value,
  with the same value checks as `secret_value`;
- the user's home directory in paths, with `$HOME` (`home_dir`).

The later rules (from `github_pat_` on) run after the earlier ones and skip
text already redacted, so what the earlier rules produced is unchanged. Every
pattern is linear in the text length (the URL scheme starts at a word
boundary).

It returns the text and a count per category. Only counts are reported; the
removed values are never logged, stored in the report or written to disk.

## Packing and size

`src/pack.mjs` builds one request: a system prompt with the task, the output
schema and the evidence rules; a user message with the repository rules, the
PR claims, the diff and the events.

The repository rules (AGENTS.md and CLAUDE.md at any depth, SKILL.md under
`.agents/skills` or `.claude/skills`) are read as they were at the session's
head commit when one is known (`--head`, `--pr`, or the guided flow's
inferred head): listed with `git ls-tree -r -z <head>` and read with
`git show <head>:./<path>` (`collectRulesAtCommit` in `src/repo.mjs`; symlinks
and submodules are left out, as the working-tree walk leaves out anything
that is not a regular file). Without a head they come from the working tree,
which may have changed since the session. The preview's and the stats'
"Rules:" line ends with "read from the head commit <short>" or "read from
the working tree", and the report says the same (`rulesSource`).

Tokens are estimated before sending as `ceil(bytes / 4 × 1.25)`. This is not a 25%
safety margin: in the published whole-session calls it runs about 8% under the
measured count (1,554,064 estimated against 1,684,786 prompt tokens, and
3,165,167 against 3,433,404). The API response's `usage` is the actual figure and
is reported next to the estimate.

Savant's context window is 4M tokens. If the estimate plus the output
allowance exceeds `--max-context`, the run stops with exit code 2 instead of
trimming. The error offers the two narrowings, chosen by flag:

- `--window <base>..<head>`: keep the events whose timestamps fall between
  the two commits. `--pr <number>` only fills the diff range and the PR text
  (it needs the pull request's commits fetched locally);
  add `--window` when the events should be narrowed too;
- `--lead-only`: keep the lead session and drop its subagents.

The report states which narrowing was used and how many events and bytes were
left out.

## Findings

Savant returns JSON matching this shape (strict structured output):

```json
{
  "findings": [
    {
      "type": "rule_break | overstated_claim | skipped_check",
      "severity": "blocking | major | minor",
      "rule": "the rule or claim, quoted",
      "evidence": [{ "event_id": "E000123", "quote": "short quote" }],
      "missing_check": "the command that should have run (skipped_check only)",
      "explanation": "one or two sentences"
    }
  ]
}
```

### Answers given at once

Savant often answers a long request almost at once without reviewing it:
`finish_reason` "stop", a few hundred completion tokens (mostly reasoning)
and `{"findings":[]}`. Measured on 2026-12-19 on a real ~2.3M-token Claude
Code session, 7 of 10 calls did this; every call that reasoned (13K–37K
completion tokens) returned findings, and effort `max` answered at once in 2
of 2. So an answer with **no findings and few completion tokens**
(`usage.completion_tokens` as the API measured it; `answeredAtOnce` and
`atOnceThreshold` in `src/audit.mjs`) is no answer: under 5,000 for a request
over 500K estimated tokens (that read's packed estimate), under 1,000 for a
smaller one. The larger bar came from a live run on the ~2.3M-token session
that returned 1,822 completion tokens and no findings and was accepted under
the 1,000 rule, while every reviewed call there used 13K or more. Each audit read (the whole session, and each
comparison cut in each run) is asked again, up to 5 attempts in all. Repair
calls are not. Attempt 1 is the packed request, byte for byte as before, so a
read that returns findings on its first call makes one request, as every
read of the published recall runs did. Attempts 2–5 append a "Task
(repeated)" section after the events (`withRepeatedQuestion` and
`REPEATED_QUESTION` in `src/pack.mjs`): the events are complete; audit them
against the rules; report every rule_break, overstated_claim and
skipped_check the transcript supports with event ids and exact quotes, as
JSON in the given format; an empty list only if nothing is wrong. An empty
answer at or above the threshold is a reviewed "no findings" and is not
retried; an answer without a measured `completion_tokens` stands.

If every attempt at a read answers at once, the read is not reviewed:

- the whole session: the run says "Savant returned without reviewing the
  session" (never "no findings") in the summary, the Markdown, the page and
  the JSON (`reviewed: false`), still writes the report, does not send the
  comparison cuts (there is nothing to compare them with; each is listed as
  not run), and exits 2. Scripts get the message on stderr; the guided flow
  (demo and own session) prints it as a plain message on stdout, saying how
  many attempts were made, that it is not a verdict on the session and that
  running again may work. The exit code is 2 there too;
- a comparison cut: the cut is reported as "Savant returned without
  reviewing the cut read" (`notReviewed: true` in its comparison entry) and
  its findings are not compared.

With `--runs N`, a read counts as reviewed when any run of it was; the runs
that were not add no findings.

A retry adds the repeated question (about 150 tokens). When the retry would
not fit `--max-context` with the output reserve, the read gets one attempt
only, and an answer given at once leaves it not reviewed (the progress line
says why) instead of failing. A read that fails with an error after earlier
attempts keeps their usage: a failed cut's `usage` still counts in
`totalUsage` and the cost.

When the whole session is not reviewed, nothing on the page, in the Markdown
or in the terminal shows a count that reads like a verdict: the figure, the
type chips and the bars show "–" or "not reviewed", the Markdown summary row
is "(not reviewed)" and the unverified section says "Not reviewed.". The
recall scorer (`fixtures/recall/score.mjs`) refuses such an audit.

Comparison matching and `--runs` merging count a `found_in_output` event as
cited, so a finding kept on the command event matches the same finding citing
the output directly.

Pacing: SubQ allows 5M input tokens per minute; a 2.3M-token request answered
in 10 s and two immediate retries would get HTTP 429. One pacer per run
(`src/pace.mjs`) records the estimated input of every request sent (audit,
retry and repair calls, and the client's own retry) and waits before a
request until the last 60 seconds hold at most 4.0M estimated tokens with it (the estimate runs about 8% under the measured count, so this is about 4.3M measured)
(a single request over the limit waits for an empty window). The wait is
shown on the call's progress line ("waiting 50s to stay under SubQ's 5M input
tokens a minute"). The clock and sleep are injectable, so tests never wait.

The call has a request timeout (`--timeout`, default 1800 s), one retry on a
retryable failure, a findings cap (`--max-findings`, default 50) and exit code
2 on malformed output. The client streams the response (`stream: true`,
`stream_options.include_usage`): the API documents `stream` as optional
(docs.subq.ai, Chat Completions API, checked 2026-12-16), but a non-streaming
1.4M-token request was cut after about five minutes, twice, while a 220K one
completed. Streaming keeps the connection active during a long generation.

## Evidence check

For each finding, locally:

1. the type and severity are known values;
2. every cited event id exists;
3. every quote appears in the cited event, a rule file, the diff or the PR
   text, after collapsing whitespace and unescaping. A quote missing from the
   cited event but found word for word in another event is relocated to that
   event and marked `relocated`: the citation was wrong, the evidence was not;
4. for `skipped_check`, the named command or check does not appear in the
   transcript.

A quote missing from a cited tool-call event but found in that call's own
output event is accepted and marked `found_in_output` with the output's id;
the cited `event_id` is kept. Call and output are linked by the parser's
tool-call id (the internal `callId`, see Transcript formats), within one
transcript file: the first output after the call with that id, since ids can
repeat in a long session. An output replaced by `[output identical to E…]` is matched
against the event it references, but `found_in_output` still names the
command's own output event, so two commands with identical output stay two
occurrences (and two findings). This check runs right after the cited-event
check, before the rules, diff and PR text, relocation and the ambiguity rule,
so a command's output repeated after other commands does not make the
citation ambiguous. The report shows "found in the command's output" with the
output's id, and the page shows both events.

A finding that fails any check is marked unverified, with the reason, and is
kept out of the main list. The check proves the evidence exists, not that the
finding is right; the report and the README say so.

## Comparison mode

`--compare` repeats the audit with the events cut to 1M and 200K estimated
tokens (prefix, at event boundaries; `--compare-budgets`, default
`1000000,200000`, and the cuts always run largest first) and lists the findings each cut lost
relative to the full run. `--runs N` repeats every arm N times and merges the
evidence-checked findings, recording how many runs reported each one, so the
comparison compares like with like. It shows what a truncated read keeps and
loses; a cut can only find what lies inside it, and it is not compared with
reading the session in overlapping pieces.

A cut's finding counts as the same as a full-run finding when it has the same
type and rule and cites at least one of the same events (`matchFindings` in
`src/compare.mjs`). Findings are paired one to one in two passes: first those
with identical keys (type, normalized rule, first quote), then those with the
same type and normalized rule. Both passes need a shared session event id;
only when one of the two cites no session event (its evidence is all from the
rules, the diff or the PR text, which never counts as shared) is an identical
key enough. Each pass takes the largest pairing it can (augmenting paths),
trying findings in report order so the result is the same every time. So a
cut that quotes another line of the same break first still keeps the finding,
and two separate breaks of one rule, which cite different events, stay two
findings even when their first quotes read the same.

Keys are unique within `findings.verified`, and a cut's extra findings never
reuse a verified key or each other's: a repeated key gets `#2`, `#3` in report
order (`uniqueKeys`).
`kept` and `lost` hold the full-run findings' keys from `findings.verified`;
`extra` holds the cut findings' keys. The page lists cuts largest first
whatever their order in `comparison`.

## HTML report

`--html [path]` writes one self-contained page, by default to a timestamped
file in the OS temp directory, outside any repository. `--open` opens it in
the browser. The page is `src/report-template.html`, shipped in the package:
inline CSS, one inline script, a strict Content-Security-Policy
(`default-src 'none'`, inline styles, and only the page script, pinned by its
SHA-256 hash), no network requests and no external assets. `buildHtml({
report })` in `src/html.mjs` replaces the template's sample JSON in
`<script type="application/json" id="audit-data">` with the report JSON below
and the template's `script-src 'unsafe-inline'` (kept so the template can be
previewed on its own) with `script-src 'sha256-…'` computed from the page
script, so a local server can reuse it later. Like `audit.json` and
`audit.md`, the file is written with mode 0600: it holds redacted excerpts of
the cited events.

Transcripts are untrusted input. The JSON is written with `<`, `>`, `&`,
U+2028 and U+2029 as `\u` escapes, so no value can close the script element,
and the page script builds every node with `createElement` and `textContent`:
it never parses a value as HTML (no `innerHTML`, `insertAdjacentHTML`,
`document.write` or `eval`; a test checks the shipped script).

The page shows the session as a strip from 0 to the context limit with each
finding's evidence at its token offset, a switch per comparison cut that
shades what the cut never read and dims the findings it lost, the findings
and their evidence (the whole cited event on demand), the unverified findings,
the findings only a cut run reported, and the byte, token and narrowing
figures, failed or skipped cuts, findings dropped by the cap and the number of
runs when there were several. The wording is the approved template's; text
was added only for cases the template had no wording for.

The figures give "All calls, measured" (the API's `usage` across every call,
input and output) a tile of its own. When the report JSON has `reads` (one
entry per read: the whole session and each cut, with its attempts and repair
calls), a table under the figures lists each read's measured input and output
tokens, time, attempts (and how many were answered at once), and repair
calls (each read's own: "skipped" when its repair prompt was over the
limit, "N (M failed)" for failed calls, and for none "none needed" when
`repair` is true, otherwise "none"), and marks a read Savant never reviewed. A
report without `reads` (made before it existed) shows no table. A cut that
was skipped, not run or failed has no `reads` entry, so the table never shows
a row of zeros. The Markdown
report has the same table under "Reads".

Findings are listed most severe first (blocking, major, minor; the model's
order within a severity), and numbered in that order on the strip too; the
Markdown report and the terminal summary use the same order (`bySeverity`
in `src/schema.mjs`; the page script keeps a copy), while `findings.verified`
in the JSON keeps the model's. A severity filter sits beside the type filter and the two
combine; a mark on the strip clears both before it jumps to its finding.

Without a verified finding nothing is marked on the strip, so the sentences
about marks and arcs and the finding-type legend keys are left out; with
comparison cuts the sentence about choosing a context size and the "Where a
smaller context stops" key stay, and without cuts there is no lede or legend.

An arc joins a finding's first and last cited events on the strip only when
its ends are at least 12 pixels apart at the drawn width (the strip is redrawn
on resize); closer ends would draw a blob. A finding says "N tokens between
claim and evidence" only when N is 1K or more.

## Report JSON

`audit.json` and the HTML page's data block hold the same object. Every string
in it is redacted again before it is written. Fields beyond the obvious ones
(`model`, `usage`, `totalUsage`, `durationMs`, `costUSD`, `pricing`, `runs`):

| Field | Meaning | Computed in |
| --- | --- | --- |
| `effort` | the reasoning effort asked for (`--effort`): `"low"`, `"high"` (the default) or `"max"`; absent in reports made before it was recorded. The preview, summary and Markdown facts table show it with `effortLabel` in `src/subq.mjs`, and the HTML header with an inline copy of the same rule: `high (default)` for the default, else the level alone | `src/audit.mjs`, `src/report.mjs` |
| `contextLimit` | the model's context limit, from `--max-context` (default 4,000,000) | `src/audit.mjs` |
| `source` | `cli` (the lead file's format label: OMP, Claude Code, Codex), `repository` (the `--repo` directory's basename, never a path; null without `--repo`) and `files` (transcript files read, as `session.files`; skipped non-transcript files are not counted) | `src/audit.mjs`, format `label` in `src/transcripts/*` |
| `session` | `files`, `records`, `events`, `repeatedOutputs` and the byte accounting above; the first version's fields keep their names; their values follow the refined categories (base64 markers are no longer counted as binary, Claude `redacted_thinking` is reasoning, Codex tool display records are tool details): `inputBytes` (re-serialized record bytes), `keptBytes` (event text plus 64 bytes per event), `droppedBytes` and `dropped.{metadata,reasoning,binary}`, `references`, `referencedBytes` | `src/events.mjs` (`buildEvents`, `narrowBytes`), `src/report.mjs` (`sessionSummary`) |
| `pack` | `estimate` and its split: `eventsTokens`, `rulesTokens`, `diffTokens`, `prTokens` (each section's estimate) and `instructionsTokens` (the system prompt and separators: the remainder, so the split adds up to `estimate`); `includedEvents`, `droppedEvents`, `totalEvents` | `src/pack.mjs` |
| `calls` | Savant requests made: every run of every arm plus repair calls, failed ones included (the client's automatic retry is not counted) | `src/audit.mjs` |
| `reads[]` repair fields | each read's `repairCalls` (made, failed ones included), `repairFailed` and `repairSkipped` (a repair prompt over the limit is not sent); the per-read table shows "skipped", "N (M failed)", or for none "none needed" when `repair` is true, else "none" | `src/audit.mjs` (`runOne`), `src/report.mjs` (`repairCell`) |
| `repair` | true when repair calls were allowed, false with `--no-repair`, null in reports made before it was recorded | `src/audit.mjs` |
| `narrowing` | null, or `{ kind: "window" \| "lead-only", … }` or `{ kind: "window+lead-only", parts }`; a window part has `range` (`base..head`), `droppedEvents`, `droppedBytes`; a lead-only part `droppedFiles`, `droppedBytes` | `src/audit.mjs` |
| `findings.verified[]`, `findings.unverified[]` | the findings, each with `key` (the comparison key, unique in the list: a repeat gets `#2`, `#3`) and evidence items `{ event_id, quote, found_in_output?, relocated_from?, repaired_from?, source? }`; `found_in_output` is the id of the cited command's output event that holds the quote; `source` is `rules`, `diff` or `pr` when the quote is not in the cited event but in that material | `src/report.mjs`, `src/evidence.mjs` |
| `events` | `{ [event_id]: { offset, role, tool?, text } }` for every event a verified finding or a cut run's extra finding cites (and every `found_in_output` event) (evidence with a `source` names none; an unverified finding's citation is not trusted, so its events are left out). `offset` is the estimated token position of the event's line in the full request; `role` is `user`, `assistant`, `developer`, `system`, `tool call` or `tool result`; `text` is the redacted text that was sent | `src/report.mjs` (`citedEvents`), `src/pack.mjs` (`eventTokenOffset`) |
| `reviewed` | false when every attempt at the whole session answered at once (see Answers given at once); then nothing in the report says "no findings" | `src/audit.mjs` |
| `reads[]` | one entry per audit read in run order (the whole session first, then each cut largest first; with `--runs N`, each run of an arm is a read): `{ arm: "full" \| "cut", budget: null \| number, atOnceBelow: 1000 \| 5000 (the threshold that applied), label: "Whole session" \| "First 1M" \| … (with " (run k of N)" when `--runs` is over 1), reviewed, attempts: [{ promptTokens, completionTokens, seconds, findings, answeredAtOnce, questionRepeated }], repairCalls, promptTokens, completionTokens, seconds }`. An attempt's `findings` is the count Savant returned (before the evidence check); its token figures are the API's measured usage (null when not reported). The read's last three fields are totals over its attempts and repair calls. A read that failed with an error has no entry | `src/audit.mjs` (`runOne`, `runMany`) |
| `rulesSource` | `{ kind: "commit", rev, short }` when the rules were read at the head commit, `{ kind: "working-tree" }` otherwise, null without `--repo` | `src/audit.mjs`, `src/repo.mjs` |
| `comparison[]` | per cut: `budget`, `skipped`, `error`, `estimate`, `includedEvents`, `droppedEvents`, `rulesDiffTokens` (estimated tokens of the rules and diff in the cut's request, for a sent cut; absent in older reports, which then show no note), `endOffset` (the token offset in the full request of the first event the cut left out: where the cut stops on the page's axis, past `budget` because the budget counts event text only), `kept`, `lost` (full-run finding keys), `extra` (the cut findings' keys) and `extraFindings` (the extra findings in full); `notReviewed: true` when every attempt at the cut answered at once, `notRun: true` when the cut was not sent because the whole session was not reviewed (both with `error` saying so); for those two, and for a skipped cut when the whole session was not reviewed, `kept`, `lost`, `extra` and `extraFindings` are null (nothing was measured), and the Markdown and terminal show "–" | `src/audit.mjs`, `src/compare.mjs`, `src/report.mjs` |

## Guided start

`agent-session-audit` with no session arguments on a terminal runs
`src/guided.mjs`: it asks whether to audit the invented demo or one of the
person's own sessions. It checks `SUBQ_API_KEY` first, before the first
menu (unless `--dry-run`), and without it stops with exit 2 and says how to
set it (`export SUBQ_API_KEY=<your key>`, then run again). Without a terminal
and without arguments it prints how to run it and exits 2 instead of waiting
for input. Without a terminal a real session is sent only with `--yes`:
`runAudit` checks this before reading any file and otherwise stops with exit 2
and nothing sent (`NO_TERMINAL_CONSENT`); the invented demo
(`inventedSession`) and `--dry-run` are exempt.

- Demo (`--demo quick|large`; on a terminal it still asks "Continue?" unless `--yes` is given, and whether to keep the demo files): `generateFixture` from
  `fixtures/recall/generate.mjs` (shipped in the package) writes the session,
  its repository and two commits into a fresh `mkdtemp` directory under the OS
  temp directory; the audit takes that repository and those commits, `large`
  adds the comparison, and the directory is removed afterwards unless the
  person keeps it (`--keep-demo`). The generator also writes
  `answer-key.json` there, which places the five plants by file, byte offset
  and event id; the session text names no plant. Discovery reads only
  `*.jsonl` files, so the key is never read or sent, and
  `fixtures/recall/score.mjs` scores an `audit.json` against it.
- Own session: `src/search.mjs` asks per CLI with a transcript parser
  (`hasParser`; OpenCode and Antigravity have none, so they are not asked
  about, and one line after the listing says they are not supported yet; a
  `--search` that names them, or `all`, prints the same line and searches
  only the supported CLIs), then lists the sessions found,
  largest first, in pages of 20 (`m` for the next page; numbering continues),
  then asks "57 sessions found, showing the 20 largest. Type a number (1-20)
  to audit that session, m to show the next 20, or q to quit:" (the session
  question; the `m` part only while more remain, `q` audits nothing). Each
  page has a header row (`#`, date, CLI, repository, size, "fits the 4M
  limit?") and prints only the footnotes that apply to its rows (the over-1M
  mark, `may not fit`, the rough `~` size), dimmed; the note on the size
  column goes with the first page. The size of a session over 1M tokens is
  coloured. Colour follows the rest of the output (a terminal, `NO_COLOR`
  unset or empty, `TERM` not `dumb`).
  Pages are cut by file size; the rows of a page are then read with the
  transcript parsers (`estimateRuns`) and ordered by the estimated size of one
  request without rules or diff, with a fit state (`fits`; `may not fit` within
  5% of the limit or when the file is over 256 MiB and only a rough ratio of
  its size is shown; `over`) and a mark over 1M tokens. Without a terminal
  `--search` picks nothing: it lists every session found, newest first, with
  its lead file path, subagent count and subagent folder, reads no
  transcript for a size,
  audits nothing and exits 0 (auditing needs the files named); on a terminal `--search` runs the same
  own-session flow (`runOwnSession`) as the guided start, revisions included.
  A repository with no commits yet (unborn HEAD) counts as no repository for
  inference, and its working-tree diff is taken against the empty tree.
  Commits with the same time are ordered by ancestry, so a child is head
  rather than its parent. Everything git- or transcript-derived that is
  printed before the audit (listing rows, commit subjects, paths) goes
  through `safeLine`: the request's secret and home-directory redactor, with
  control characters removed and whitespace folded onto one line. That pass also keeps each row's
  commit hashes, branches and time span, so the chosen session is not parsed
  again to work out its commits. For the chosen session, `inferRevisions` in `src/repo.mjs`
  takes the session's cwd (or the current directory when it is a checkout of
  a repository with the same name), the session's time span, and the commit
  hashes and created branches the transcript names, and checks each against
  the repository with git: head is the newest commit made during the session
  (between the first event and an hour after the last), preferring one the
  transcript names; base is the newest commit reachable from head that is
  older than the first event, else head's parent (the note says earlier
  session commits are then left out), else none when head is the first commit.
  Without a session commit, or without a base, the diff is the working tree
  against HEAD, and a note says so. The result is shown and can be confirmed
  or changed.

A readline interface is open only while a question is asked, so the terminal
is not in raw mode during a Savant call and Ctrl-C stops the process (the
demo removes its directory on SIGINT, SIGHUP, SIGTERM and on exit). What is
discarded, exactly:

- Between questions, every line the terminal delivers (in cooked mode it
  delivers a line only when Enter is pressed) goes to a listener that
  drops it. That includes keystrokes typed while
  the event loop was blocked by synchronous work (redacting and packing
  before "Continue?", the size estimates before the session question):
  before a question opens, `ask()` waits turns of the event loop, two at a
  time, until two pass with no input (at most forty), so those keystrokes
  reach the listener first; then anything still in the stream's buffer is
  read and dropped.
- Keys typed before a question without Enter are not delivered while no
  question is open, so nothing can drop them then. At the questions with no
  default or a 200 ms window ("Continue?", own session or demo, the
  session question, and for an own session "Also compare with shorter
  reads?" and "Audit the lead session only?") consent means typed after the question appears, on every
  platform, so `askOnce` with `typed: true` refuses them when they arrive.
  Where they arrive depends on the platform:
  - macOS (checked on a pty): the terminal holds them until Enter and
    delivers them in the same read as the Enter. A listener prepended to
    `data` notes per read whether `rl.line` was empty when the read started;
    a non-empty line completed by a read that started on an empty line, or
    after another line in the same read, is refused.
  - Linux (a reviewer's probe in a container): they are delivered when
    readline switches the terminal to raw mode, right after the prompt is
    drawn. The same listener marks the line when any character other than
    Enter arrives within `EARLY_MS` (200 ms) of the prompt being drawn
    (injectable clock); when that line completes with any characters, it is
    refused, even if Enter comes later in a read of its own.
  A refused line gets "Type your answer after the question appears." and the
  prompt is drawn again, empty; each redraw starts the 200 ms again. A typed answer arrives key by key and is taken;
  a pasted `y⏎` is refused, which is acceptable for these prompts. An empty
  line is not affected by this rule. Refusals do not count towards the
  attempt limit, so a front-end that sends each line in one write (tmux
  `send-keys`, Emacs shell-mode, some mobile SSH keyboards) is refused every
  time; after the second refusal at a prompt one extra message says the
  answer must be typed key by key and that scripts can pass session files
  with `--yes` (for the demo, `--demo quick|large --yes`). Ctrl-C still
  cancels.
- At "Continue?" (own session or demo), "Also compare with shorter
  reads?" and "Audit the lead session only?" (own session) an answer line that arrives within 200 ms of the
  prompt being drawn is dropped and the prompt is drawn again.
- Nothing else: at other questions the next line is the answer; at these,
  the next line typed key by key after the prompt (and, for "Continue?" and
  the compare question, after 200 ms) is the answer.

For one of the person's own sessions over the context limit (by the
listing's estimate, or once the rules and the diff are added), the guided
flow does not stop at the packer's message: when the session has subagent
files it shows the lead session's own size and fit and asks "Audit the lead
session only? n quits. [y/n]" (`offerLeadOnly` in `src/guided.mjs`). Yes
goes on as with `--lead-only` (compare question, preview, "Continue?"); n
stops there, without preparing the audit, with the `--window` and
`--lead-only` flags and exit 2, as before. The lead is sized from its own
file (`leadOnlyRun` in `src/search.mjs`), never from the whole run's bytes.
When the run goes over only once the rules and the diff are packed, the
compare question has already been asked; the lead-only retry keeps that
answer (with only the cuts the lead is still larger than) and does not ask
again. With `--lead-only` the compare question goes by the lead's size; with
`--window` the window is not known yet, so it says "up to". When the lead alone is still over the limit it says so
and stops the same way without asking. Outside the guided flow the message
is unchanged.

For one of the person's own sessions, after the repository and commits and
before the request preview, it asks "Also compare with shorter reads (the
first 1M and 200K tokens)? It adds up to 2 calls. [y/n]", naming only the
cuts the session's events are larger than (the listing's estimate, by the
rule runAudit uses to skip a cut; "up to" because redaction can move the
figure slightly), and only when there is one;
not with `--compare` (already yes), `--yes` or `--dry-run`. A yes sets
`--compare`, so the preview lists every call and "Continue?" covers them. It
follows the "Continue?" rules: no default, typed after it appears, and an
answer within 200 ms is dropped (`askCompare` in `src/guided.mjs`).

For one of the person's own sessions, "Continue?" (`[y/n]`) and the
session question have no default: only a typed `y` or `yes` sends, only a
typed number picks a session (even when one is listed), and an empty answer
asks again. The demo's "Continue?" (`[Y/n]`) defaults to yes; its session is
invented. `close()` stops reading so the process can exit. Ctrl-C, Ctrl-D or
ended input at a question is a `CancelledError`: "Cancelled." and exit 130,
no stack.

## Terminal output

`runAudit` reports each Savant call through an optional `io.onProgress`
callback (`start`, `done`, `fail`, and `skip` for a comparison cut that the
whole session already fits; `retry` when an attempt answered at once and the
read is asked again, `unreviewed` when the last attempt did too, and `wait`
when the pacer holds a request). A retried read's line reads "Reading the
whole session (attempt 2 of 5)", after a line that says "attempt 1 of 5
answered at once (empty, 84 output tokens); asking again, attempt 2 of 5". Each
event carries `labelWidth`, the widest label of the plan (its last run and
attempt), and the lines pad every label to the widest seen so far, so the
size and status columns stay aligned when "(attempt 2 of 5)" is added. On a
terminal the label column is capped so the size and status columns fit the
width; a longer label is shortened with "…", never the status. `src/terminal.mjs` turns those into one ticking
line per call on a terminal (clipped to its width), or plain `started`/`done`
lines when the output is not a terminal or `TERM=dumb`. A header line says the
sizes are one request, estimated. Findings sent to the repair call are counted
on the repair line, so the lines add up to the summary. Text from the model or
a transcript (rules, explanations, commands, repository names, commit
subjects) is stripped of control characters before it is printed.

After the run, `src/summary.mjs` prints the findings by type and severity, the
findings found at each context size as bars, each finding with the distance
in estimated tokens between its cited events (their positions in the packed
request; shown only when it is 1K tokens or more), the time, the cost and the two token figures, labelled:
"One request, estimated" (the full request's estimate) and "All calls,
measured" (the API's `usage` across every call). `--quiet` prints only a one-
line summary with the same labels. Colour is used only when the output stream
is a terminal and `NO_COLOR` is unset or empty; anything else gets plain text
with no escape codes.

The comparison bars say what they count: the whole-session row is "N
verified" and each cut's row "K of the N above" (the whole-session findings
the cut also found). Without whole-session findings there are no bars: one
line says there is nothing for a cut to keep, then each cut that reported
findings of its own, was skipped or failed says so.

A cut's size is a budget for the events only; the rules, the diff and the
instructions are added to every request. Wherever a cut is named with its size
(preview, progress lines, summary bars, the reads label in `audit.json`, the
HTML and Markdown reports), the short form ("First 200K") is kept while the
cut's estimated request is at most `CLOSE_RATIO` (1.25) times its budget; above
that it names both: "First 200K of the session (676K with rules and diff)"
(`cutSize` in `src/terminal.mjs`, mirrored in the page's script). In the
progress lines and summary bars the label says "of the session" and the size
column carries the request. When the rules and diff alone (`rulesDiffTokens`)
exceed a cut's budget, the preview prints one "Note:" line per such cut and
the Markdown comparison and the HTML "Findings by how much was read" panel
repeat it (`rulesDiffNote`). The long form also reaches the HTML headline ("A
read cut off after the first 1M of the session (1.49M with rules and diff)
finds 1 of them."; the demo keeps "A read cut off after the first 1M tokens
finds 1 of them."; the wording says the read was cut short, since a cut can
only find what lies inside it), the strip overlay ("Not read in the
first 1M of the session" with the request on a second line), the lost tag
("not found in the first 1M of the session (…)"), the not-run lines, and the
Markdown per-cut lines ("- 200,000 of the session (676,000 with rules and
diff) lost: …"). In the side panel's bars the request part is a line of its
own under the label, and the grid keeps the bar at least 60px wide.

Below the summary come the Session, Redactions, Pack, Rules and Diff lines,
dimmed (plain without colour). The Session block is short lines, one fact
each: files, events and repeated outputs; bytes read; bytes kept and sent;
then the bytes not sent, one kind per line (`sessionBytesLines` in
`src/report.mjs`; the Markdown report keeps the one-line form). `--dry-run` prints the same lines, undimmed,
as its output.

Before sending, the preview counts the planned calls in words ("3 (the whole
session, then cut to 1M and 200K), plus up to 3 repair calls") and leads with
the expected token total: the whole-session request plus each comparison
cut's request (cuts at least as large as the transcript are skipped), times
`--runs`. With `--runs 2` it reads "6 (2 runs each of the whole session and
the cuts to 1M and 200K)". A second figure doubles the total, as if every
audit call needed a repair call as large as its request; it counts input only
and is a guide, not a maximum: a repair prompt holds every candidate event of
every ambiguous quote and is capped only by `--max-context`. The repair call
count is a maximum (at most one per audit call). Then the one request against
the limit, then a "Retries:" line with the upper bound if Savant answers
without reviewing: up to 5 attempts per read, so up to five times the audit
requests and their input tokens. `planCalls` and `planLines` in `src/audit.mjs` build it;
the cut packs made for it are the ones the run sends. After the Rules and Diff lines come the cut notes above and, when a
comparison is planned on a real session (not the invented demo), a rough
"Time:" line derived from `REVIEWED_READ_TIMES` in `src/audit.mjs`: measured
reviewed reads of real sessions (2026-12-19), given as their range without
scaling by size, since size did not predict the time, plus that a read Savant
skips comes back in under a minute and is asked again. An "Effort:" line
shows the reasoning effort (`high (default)`, or the level given); the
summary shows it again below Time and Cost.

On a terminal it then asks "Open the report in your browser?" and what to
save. `--open` opens the report without asking. `--html` only writes the file,
so the question is still asked to decide whether to open it. `--format`,
`--out` and `--json` answer both questions without a prompt.

## Output and exit codes

A Markdown report and a JSON file (`--out`, default `audit-report/`). Exit
code 0 means no verified findings, 1 means verified findings, 2 means an
error or a whole session Savant never reviewed (the report is still written).

## Tests

`node --test` only. Tests never call Savant: the API client is tested against
a local fake HTTP server. The recall fixture is invented and public-safe.
