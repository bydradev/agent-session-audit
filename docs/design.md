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
  ref: "E000045"             // set when an identical output was replaced by a reference
}
```

### What is kept and what is dropped

Kept: user, developer and assistant text, tool calls (name and arguments)
and tool results (full output).

Dropped, and counted by category:

- storage metadata records (`session`, `session_init`, `custom`,
  `custom_message`, `model_usage`, `model_change`, `thinking_level_change`,
  `title`, `title_change`, `change`, `compaction`);
- encrypted or private reasoning (assistant `thinking` blocks);
- binary and base64 payloads (non-text content blocks, and `data:…;base64,`
  bodies inside text).

An output byte-for-byte identical to an earlier event's output is replaced by
`[output identical to E000045]`. The reference is an event, not a copy, so the
report can say how many bytes that saved. Tool outputs are the only deduped
text; a repeated user or assistant message stays as written.

The parser reports bytes before and after, event count, dropped counts per
category and referenced count.

### Transcript formats

`src/transcripts/omp.mjs` implements the OMP format: JSONL under
`$HOME/.omp/agent/sessions/<escaped-cwd>/<timestamp>_<id>.jsonl`, with child
sessions in a directory of the parent's session id and `parentSession`
pointing at the parent file. A format module exports
`{ name, detect(filePath, firstRecords), parse(filePath, records, context) }`.
`src/transcripts/index.mjs` picks the first module whose `detect` accepts the
file, so more CLIs can be added without touching the pipeline.

`src/transcripts/claude.mjs` implements Claude Code's format:
`$HOME/.claude/projects/<escaped-cwd>/<session-id>.jsonl`, with subagent
transcripts under `<session-id>/subagents/` and, in older versions,
sidechain records inside the lead file. A file counts as a sidechain only
when all of its conversation records are sidechains; children are linked by
`sessionId`/`parentUuid` and the subagents directory, whose session id is
validated like the OMP one. Claude tool-result blocks carry only a
`tool_use_id`, not a tool name, so those events have no `tool` field.

## Redaction

Before anything leaves the machine, `src/redact.mjs` replaces:

- API keys and tokens: `sk-…`, `oc_sk_…`, GitHub `gh[pousr]_…`, AWS `AKIA…`,
  Slack `xox…-…`, Google `AIza…`, JWTs (`eyJ…`), `Authorization: Bearer …`
  headers and PEM private-key blocks;
- the user's home directory in paths, with `$HOME`.

It returns the text and a count per category. Only counts are reported; the
removed values are never logged, stored in the report or written to disk.

## Packing and size

`src/pack.mjs` builds one request: a system prompt with the task, the output
schema and the evidence rules; a user message with the repository rules, the
PR claims, the diff and the events.

Tokens are estimated before sending as `ceil(bytes / 4 × 1.25)`: four bytes per
token with a 25% margin. The API response's `usage` is the actual figure and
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

A finding that fails any check is marked unverified, with the reason, and is
kept out of the main list. The check proves the evidence exists, not that the
finding is right; the report and the README say so.

## Comparison mode

`--compare` repeats the audit with the events cut to 1M and 200K estimated
tokens (prefix, at event boundaries; `--compare-budgets`, default
`1000000,200000`, and the cuts always run largest first) and lists the findings each cut lost
relative to the full run. `--runs N` repeats every arm N times and merges the
evidence-checked findings, recording how many runs reported each one, so the
comparison compares like with like. It is the evidence for the long-context claim, so
it is part of the product, not an extra.

## HTML report

`--html [path]` writes one self-contained page (inline CSS only, no network
requests and no external assets), by default to a timestamped file in the OS
temp directory, outside any repository. `--open` opens it in the browser.
`buildHtml({ report, events, generatedAt })` in `src/html.mjs` is the page
builder, so a local server can reuse it later. Every string from a transcript
is HTML-escaped: transcripts are untrusted input.

## Guided start

`agent-session-audit` with no session arguments on a terminal runs
`src/guided.mjs`: it asks whether to audit the invented demo or one of the
person's own sessions. Without a terminal and without arguments it prints how
to run it and exits 2 instead of waiting for input.

- Demo (`--demo quick|large` without questions): `generateFixture` from
  `fixtures/recall/generate.mjs` (shipped in the package) writes the session,
  its repository and two commits into a fresh `mkdtemp` directory under the OS
  temp directory; the audit takes that repository and those commits, `large`
  adds the comparison, and the directory is removed afterwards unless the
  person keeps it (`--keep-demo`).
- Own session: `src/search.mjs` asks per CLI, then lists the sessions found,
  largest first, in pages of 20 (`m` for the next page; numbering continues).
  Pages are cut by file size; the rows of a page are then read with the
  transcript parsers (`estimateRuns`) and ordered by the estimated size of one
  request without rules or diff, with a fit state (`fits`; `may not fit` within
  5% of the limit or when the file is over 256 MiB and only a rough ratio of
  its size is shown; `over`) and a mark over 1M tokens. Without a terminal
  (`--search`) the newest session is audited, with no listing and no
  transcript read for one. That pass also keeps each row's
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

- Between questions, every complete or partial line the terminal delivers
  goes to a listener that drops it. That includes keystrokes typed while
  the event loop was blocked by synchronous work (redacting and packing
  before "Continue?", the size estimates before "Audit which session?"):
  before a question opens, `ask()` waits turns of the event loop, two at a
  time, until two pass with no input (at most forty), so those keystrokes
  reach the listener first; then anything still in the stream's buffer is
  read and dropped.
- At "Continue?" (own session or demo) an answer line that arrives within
  200 ms of the prompt being drawn is dropped and the prompt is drawn again.
- Nothing else: once a question is open and 200 ms have passed (for
  "Continue?"), the next line typed is the answer. A line typed after a
  question's prompt appears is never discarded.

For one of the person's own sessions, "Continue?" (`[y/n]`) and "Audit
which session?" have no default: only a typed `y` or `yes` sends, only a
typed number picks a session (even when one is listed), and an empty answer
asks again. The demo's "Continue?" (`[Y/n]`) defaults to yes; its session is
invented. `close()` stops reading so the process can exit. Ctrl-C, Ctrl-D or
ended input at a question is a `CancelledError`: "Cancelled." and exit 130,
no stack.

## Terminal output

`runAudit` reports each Savant call through an optional `io.onProgress`
callback (`start`, `done`, `fail`, and `skip` for a comparison cut that the
whole session already fits). `src/terminal.mjs` turns those into one ticking
line per call on a terminal (clipped to its width), or plain `started`/`done`
lines when the output is not a terminal or `TERM=dumb`. A header line says the
sizes are one request, estimated. Findings sent to the repair call are counted
on the repair line, so the lines add up to the summary. Text from the model or
a transcript (rules, explanations, commands, repository names, commit
subjects) is stripped of control characters before it is printed.

After the run, `src/summary.mjs` prints the findings by type and severity, the
findings found at each context size as bars, each finding with the distance
in estimated tokens between its cited events (their positions in the packed
request), the time, the cost and the two token figures, labelled:
"One request, estimated" (the full request's estimate) and "All calls,
measured" (the API's `usage` across every call). `--quiet` prints only a one-
line summary with the same labels. Colour is used only when the output stream
is a terminal and `NO_COLOR` is unset or empty; anything else gets plain text
with no escape codes.

On a terminal it then asks whether to open the HTML report and what to save;
`--html`, `--open`, `--format`, `--out` and `--json` answer without a prompt.

## Output and exit codes

A Markdown report and a JSON file (`--out`, default `audit-report/`). Exit
code 0 means no verified findings, 1 means verified findings, 2 means an
error.

## Tests

`node --test` only. Tests never call Savant: the API client is tested against
a local fake HTTP server. The recall fixture is invented and public-safe.
