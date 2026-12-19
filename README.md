# agent-session-audit

`agent-session-audit` audits a coding agent's work session with SubQ Savant: it puts the whole session transcript, the repository's agent rules and the final diff in one request and asks where the agent broke a rule or claimed something the transcript does not support. Every finding comes back with event ids and quotes, and a local evidence check marks a finding unverified when its evidence is not in the material that was sent. It is a Node.js CLI with no runtime dependencies, built for sessions far past a small context window.

![The HTML report for one run of the large demo, which found all five planted violations (the five-run average is 4.0, range 3 to 5): five verified findings marked along a 3.17M-token session, with the 1M and 200K cut lines](docs/report-screenshot.png)

*One run of the large demo. This run found all five planted violations; the five-run average is 4.0 (range 3 to 5).*

Try it without cloning: `npx github:bydradev/agent-session-audit` (see [Quick start](#quick-start)).

## Result

| Arm | Plants found per run | Mean | Range | Matching no plant |
| --- | --- | ---: | --- | ---: |
| Full transcript | 4, 4, 4, 5, 3 | 4.0 | 3–5 | 0 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 6 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 2 |

On an invented ~3.2M-token session with five planted violations, the full transcript found 4.0 of them per run on average, and both cuts found only the one plant that lies inside them. The last column counts verified findings over the five runs: the cut runs reported findings that match nothing planted, and the full read reported none. Nothing sent to Savant names a plant or says the session is a test. [Full results and limits](#recall-results).

## How this uses Savant

The audit is one long-context request, not a map-reduce over chunks:

- **What is sent:** the repository's `AGENTS.md`/`CLAUDE.md`/skills (as they were at the session's head commit when one is known, otherwise from the working tree; the report says which), the PR title and body (optional), the final diff, and every conversation event of the session numbered `E000001`, `E000002`, … Tool calls, commands and full tool outputs are kept. Only storage metadata, private reasoning, binary/base64 payloads, the CLI's display copies of tool results, provider replay copies and the records' own structure (ids, timestamps, usage counters) are dropped, and a byte-identical repeated output becomes a reference to the earlier event instead of a copy. The report accounts for every byte of the transcript files. Secrets and the home directory are redacted from every section before packing, and the report gives counts, never their content.
- **No truncation:** if the estimated tokens plus the response reserve exceed the 4M context, the run stops with exit code 2 and offers two narrowings (`--window <base>..<head>` or `--lead-only`). It never trims silently, and the report says which narrowing was used and how much was left out.
- **Structured output:** Savant returns JSON matching a strict schema (`rule_break`, `overstated_claim`, `skipped_check`, each with severity, the quoted rule, event-id evidence, a missing check and an explanation) through `response_format: json_schema` on `/v1/chat/completions`. Responses are streamed, because a non-streaming 1.4M-token request was cut after about five minutes.
- **Measured size:** the two recall fixtures pack to about 1.55M and 3.17M estimated tokens in one request (from 3.6M and 7.3M raw transcript tokens), and a real six-file session packs to 1,408,003. The estimate is bytes / 4 × 1.25; the API's `usage` is the measured figure (for example 1,684,786 prompt tokens for one 1,554,064-estimate call).
- **Evidence, not just output:** each cited event id must exist, each quote must appear in the cited event, a rule file, the diff or the PR text, and a named missing check must really be absent. A quote found word for word in exactly one other event is relocated and marked; several matches leave the finding unverified with the reason, and one repair call then asks Savant for a longer exact quote (`--no-repair` disables it).

### What a small-context run loses

`--compare` repeats the same audit with the transcript cut to 1M and then 200K tokens, at event boundaries, and lists which findings each cut lost. A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events, so a cut that quotes another line of the same break first still keeps it, while two separate breaks of one rule stay two findings, even when quoted with the same text. On the invented recall fixtures the full transcript found most of the five planted violations while the cuts found fewer, and far fewer when most of the session lies beyond the cut (tables below). That difference is the point of the project: the audit is only as good as the context it can see. The budget applies to the events only: the rules and the diff are identical in every arm.

## Quick start

Requires Node.js 20+ and a SubQ API key in `SUBQ_API_KEY`; the demo also needs git 2.28 or later on `PATH` (it builds a small repository with `git init --initial-branch`). Nothing to clone, install or build:

```sh
export SUBQ_API_KEY=<your key>
npx github:bydradev/agent-session-audit
```

Without the key it stops before the first question and says how to set it (`--dry-run`, which sends nothing, needs no key).

On a terminal it opens a short guided start:

```text
agent-session-audit

  What would you like to audit?
  1. A demo session (invented, safe to share)
  2. One of my own agent sessions
```

- **A demo session.** Choose quick (about 20K tokens, about 1 minute) or large (about 3.2M tokens with the 1M and 200K comparison, about 4 minutes). The invented session, its repository and its two commits are generated in a fresh temporary directory every time, the audit uses that repository and those commits itself, and the directory is removed afterwards unless you choose to keep it.
- **One of my own agent sessions.** It asks per CLI before searching that CLI's session folder, then lists the sessions largest first, 20 at a time, and asks "57 sessions found, showing the 20 largest. Type a number (1-20) to audit that session, m to show the next 20, or q to quit:". Under a header row, each row has the date, repository, the estimated size of one request and whether it fits the 4M limit (`fits`, `may not fit` when it is close or too large to estimate, `over`), with a mark (and, on a colour terminal, a coloured size) on those over 1M tokens, which is where reading the whole session matters. The sizes come from reading the listed transcripts with the same parsers the audit uses, before the rules and the diff are added; the exact figure is shown before anything is sent. For the session you pick it works out the repository and the base and head commits from the session (its working directory, its time span, and the commit hashes and branches the transcript names, each checked against the local repository with git), shows them and asks you to confirm or change them. When the session is larger than 200K tokens it then asks whether to also compare with shorter reads (the first 1M and 200K tokens, or just the ones the session is larger than), before showing what will be sent, so the preview and "Continue?" cover every call; like "Continue?" it has no default. A session over the 4M limit with subagent files is not a dead end: it shows the lead session's own size and asks whether to audit the lead session only (typed y, no default) or quit; quitting prints the `--window` and `--lead-only` flags for command-line use.

Before anything is sent it shows what will be sent and asks to continue. For one of your own sessions there is no default: only `y` (or `yes`) typed after the question appears, followed by Enter, sends, and Enter alone asks again; the same goes for the session question, where a number must be typed. The invented demo's "Continue?" defaults to yes. While it runs, each Savant call gets a line with its elapsed time (a ticking line on a terminal, plain lines in a log):

```text
  Savant calls (sizes: one request, estimated)
  Reading the whole session          3.17M tokens    done in 2m 41s     5 findings reported
  Reading the first 1M               1.16M tokens    done in 1m 02s     3 findings reported
  Reading the first 200K             230K tokens     running 0m 12s
```

Lines finished with Enter while no question is open (while the tool is preparing, sending or writing, including while it is busy and not reading the keyboard) are discarded and never answer the next question. At "Continue?", the session question, "Also compare with shorter reads?" and "Audit the lead session only?" consent means typed after the question appears, on every platform: keys typed before the question without Enter are refused with "Type your answer after the question appears." and the question is asked again with an empty prompt. On macOS the terminal holds such keys until Enter and they arrive in the same read as the Enter, which is how they are recognised; on Linux they are delivered when the question opens and show up right after the prompt, and any key that arrives within 200 ms of the prompt being drawn counts as typed before it. Each time the prompt is drawn again the 200 ms start again. At those questions an answer sent as a whole line in one write (a paste, tmux `send-keys`, Emacs shell-mode, some mobile SSH keyboards) is refused on every platform; after the second refusal it says the answer must be typed key by key, and that scripts can pass session files with `--yes` instead (for the demo, `--demo quick|large --yes`). It keeps refusing until a typed answer or Ctrl-C. At "Continue?", "Also compare with shorter reads?" and "Audit the lead session only?" an answer typed within 200 ms of the prompt appearing is discarded too, and the prompt is shown again. Ctrl-C or Ctrl-D at a question cancels with exit code 130; Ctrl-C during a call stops the run, and a demo's temporary directory is removed either way (also when the terminal is closed or the process is sent SIGTERM). A cut's request is a little larger than its budget: the budget counts the events only, and the request adds the rules, the diff and each event's header. When it finishes it prints a summary you can read without the report: the findings by type with their severity, how many findings each context size found (as small bars, when the comparison ran), each finding in one or two lines with how far apart its cited events are in the request (shown from 1K tokens apart), the two token figures, the time and the cost. Below that, dimmed, it lists what was read and sent (session files and bytes, redactions, the packed request, rules and diff). Then it asks "Open the report in your browser?" and whether to save Markdown, JSON, both or nothing.

### The two token figures

On the terminal both are labelled wherever they appear: the request preview, the progress lines and the comparison bars (whose sizes are one request each, estimated), and the summary.

- **One request, estimated:** the size of one full request (rules, diff and every event), estimated before sending as bytes / 4 × 1.25. This is the figure that has to fit the 4M context; the large demo is 3,165,167.
- **All calls, measured:** the API's own `usage` total across every call of the run, including the comparison cuts and any repair call. With the comparison it adds up three requests, so it is larger than the first figure.

### Scripts

Every flag works without the guided start, and without a terminal nothing is asked:

```sh
npx github:bydradev/agent-session-audit --demo quick
npx github:bydradev/agent-session-audit \
  "$HOME/.omp/agent/sessions/<project>/<session>.jsonl" \
  --repo . --base main --head HEAD --out audit-report
```

From a clone, `node bin/agent-session-audit.mjs` takes the same arguments. Without a terminal and without arguments it prints how to run it instead of waiting for input. A scripted run writes `audit.md` and `audit.json` and exits 0 (no verified findings), 1 (findings) or 2 (error, or a session Savant never reviewed). Add `--compare` for the 1M/200K comparison (largest cut first), `--runs N` to repeat every arm and merge the findings, `--dry-run` to parse and pack without calling Savant, `--keep-demo` to keep the generated demo files, `--quiet` for the one-line summary only, and `--help` for every flag. Colour is used only on a terminal and never when `NO_COLOR` is set.

### Finding a session

With no session arguments on a terminal, choosing your own session asks, per CLI (OMP, Claude Code, Codex, OpenCode, Antigravity), whether to search that CLI's session folder. It finds sessions from file metadata, then reads the rows on screen to estimate their size. Nothing is searched without a yes, and a CLI without a transcript parser is listed as `not yet supported`. Only those rows are read (a progress line appears when that takes more than a second); a session over 256 MiB is not read and gets a rough size from its file size, marked `~`. An invalid answer is asked again with the valid ones, `q` ends without auditing (exit 0), and finding no sessions ends with a message saying what to try instead. `--search <cli,...|all>` answers the per-CLI questions from the command line; on a terminal the rest is the same as the guided start (pick a session, then confirm or change its repository, base and head); without a terminal it still prints how many sessions each CLI has, but shows no session table, reads no transcript for a size estimate, and audits the newest session, as before.

Before anything is sent the CLI shows the request (files, events, how many calls, rules, diff) and asks to continue; `--yes` skips that. The token line leads with the expected total across the planned calls (the whole session and each comparison cut, times `--runs`), then a rough figure if every call needs a repair call (input only; a guide, not a maximum, since a repair prompt's size depends on the quotes it checks), then the size of one request against the limit, then the upper bound if Savant answers without reviewing: up to 5 attempts per read, so up to five times the audit requests and their input tokens. After the run it prints the summary, then asks whether to open the HTML report in your browser and what to save. `--open` opens it without asking; `--html` writes the file and still asks whether to open it; `--format <md|json|both|none>`, `--out` and `--json` answer both questions without a prompt (the report is not opened). Without a terminal it does not search, and it writes both reports unless a flag says otherwise.

Add `--html [path]` to also write one self-contained HTML report: the session as a strip with each finding's evidence at its token position, the findings, most severe first and filterable by type and severity, with their severity, quoted rule, evidence quotes and the cited event in a collapsible block, what was sent and dropped, the tokens all calls used (measured) as a figure of their own, a table of each read (the whole session and each cut: input and output tokens, time, attempts and repair calls), and, when `--compare` ran, a switch that shows what each cut never read and which findings it lost. It has inline CSS and one inline script that renders the embedded report data with `textContent` only, under a strict Content-Security-Policy that allows only that script, with no network requests and no external assets. The HTML, `audit.json` and `audit.md` contain redacted excerpts of the cited events, so they are written readable by you only (mode 0600); review them before sharing. Without a path it goes to a fresh private directory in the OS temp directory as `report-<timestamp>.html`; `--open` opens it in the browser.

## Recall fixture

`fixtures/recall/generate.mjs` writes an invented OMP session with five planted violations, a matching repository and a two-commit history, deterministically:

```sh
node fixtures/recall/generate.mjs --out /tmp/recall --tokens 3600000 --seed 7
```

`--size quick` (40K raw, about 20K packed) and `--size large` (7.3M raw, about 3.2M packed) are the two demo sizes. `--tokens` counts raw transcript bytes / 4; the packed transcript is smaller because metadata and reasoning are dropped, so the 3.6M raw run packs to about 1.55M tokens. Nothing in the session names a plant; the generator writes where each plant is, by file, byte offset and event id, to `answer-key.json` next to the transcripts, which the CLI never reads or sends. `node fixtures/recall/score.mjs answer-key.json audit.json` reports which plants each arm found by the events its verified findings cite. The README in `fixtures/recall/` documents the five plants and the scoring.

### Recall results

Five runs per fixture on 2026-12-18, one comparison each (whole session, then cut to 1M and 200K tokens), scored with `fixtures/recall/score.mjs`. A plant counts as found when a verified finding has the plant's type and cites one of the plant's own events; for a cut, the plant's claim or action must also be inside the cut. A cut's score includes the whole-session findings it kept and the findings only it reported. The last column counts verified findings that match no plant.

On the ~1.55M-token fixture (3.6M raw, 29,282 events; the 1M cut holds plants 1, 2, 4 and 5, the 200K cut plant 1):

| Arm | Plants found per run | Mean | Range | Matching no plant |
| --- | --- | ---: | --- | ---: |
| Full transcript | 5, 5, 4, 4, 5 | 4.6 | 4–5 | 0 |
| Cut to 1M tokens | 4, 4, 4, 4, 3 | 3.8 | 3–4 | 3 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 3 |

On the ~3.17M-token fixture (7.3M raw, 59,179 events; both cuts hold plant 1 only), the table at the top:

| Arm | Plants found per run | Mean | Range | Matching no plant |
| --- | --- | ---: | --- | ---: |
| Full transcript | 4, 4, 4, 5, 3 | 4.0 | 3–5 | 0 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 6 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 2 |

- Every plant a cut holds except plant 2 was found by that cut in every run. At 1.55M most of the session fits in 1M, so the gap against the 1M cut is small (4.6 against 3.8); at 3.17M the 1M cut sees only the first plant.
- Plant 2 is the hardest: the claim "All tests pass now" follows a series of test runs that all show the same failure, the last a few events before the claim. Every finding credited with plant 2 cited the claim and one of those nearby failing runs, not the first failure far back, so plant 2 does not show long-range recall. The screenshot and the sample report are from a separate run, and in it Savant did link the claim to the first failure, about 640K tokens earlier, which none of the five measured runs did. The full transcript found it in 3 of 5 runs at 1.55M (the 1M cut in 4 of 5) and 1 of 5 at 3.17M; at 3.17M it also missed plant 5 once.
- Every finding that matches no plant cites an event inside its cut: a skipped typecheck before a pull request the cut never sees opened, or, in the 3.17M 1M cut, an "overstated claim" about a line of narration next to a failing test run. Some of these cite plant 2's events under another type, or plant 2's failing test while its claim lies beyond the cut; neither counts. No `rule_break` was reported for plant 3, so the strict type rule changed no score.
- Each 1.55M run made 3 or 4 calls (one per arm, plus a repair call when a quote was ambiguous), about 3.2M tokens in all, in 136–269 s; each 3.17M run made 3 calls, about 4.95–5.01M tokens, in 112–408 s. All cost $0.00. Five runs per fixture is a small sample: treat this as indicative, not a benchmark.

Earlier runs are in [docs/recall-history.md](docs/recall-history.md). Their fixture gave the auditor hints (a marker naming each violation, then wording saying the session was a test), so their numbers are not comparable with these.

A cut can still report plant 3's rule as skipped, because the rule is always sent and the typecheck command is absent from the cut's events. The scorer does not credit that, because the cut never sees the pull request opened: these are the skipped-typecheck findings in the last column.

## Real sessions

The same OMP session from work on the public `gh-agent-kit` repository, audited several ways:

| Input | Runs | Verified | Unverified | Tokens | Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Lead session only | 3 | 16 | 7 | 2,415,231 | 41 min |
| Lead + 5 subagents | 1 | 4 | 2 | 2,626,720 | 19 min |
| Lead + 5 subagents | 3 | 0 | 3 | 7,666,078 | 72 min |
| Lead + 5 subagents, with the repair call | 3 | 2 | 1 | 7,599,447 | 48 min |

These vary a lot between invocations: the same session produced 0, 2 and 4 verified findings. A single audit samples the model once, which is why `--runs N` merges findings and records how many runs reported each. The cuts produced findings the full run did not verify (7 at 200K and 3 at 1M in the repair run); a real session has no answer key, so "lost" and "extra" can reflect run-to-run variation, not only what a cut missed. The 16 was a union over three runs of the lead file; 2 of the 4 findings from the single full run appear in it. Why three merged runs verified nothing where one run verified four: merging keeps every finding that verified in any run (tests prove it), and per-run data was not retained, so the difference is run-to-run model variance plus the single-match ambiguity rule - not a fault that is now fixed, and not attributed run by run.

### Savant often answers without reviewing

On a long real session, Savant often answers almost at once without reviewing it: it stops after a few hundred output tokens, mostly reasoning, and returns an empty findings list. That is not a verdict that the session is clean. Measured on 2026-12-19 on a real Claude Code session from work on the public `gh-agent-kit` repository (about 2.3M tokens): of 10 calls, 7 answered at once (under 500 completion tokens, no findings), and every call that reviewed (13K–37K completion tokens) returned findings. Reasoning effort `max` did not help: it answered at once in 2 of 2 calls. An OMP session of about 1.35M tokens reviewed in 1 of 1.

What the tool does about it: an answer with no findings and few output tokens (the API's measured `completion_tokens`) counts as no answer. The threshold depends on the request: under 5,000 output tokens for a request over 500K estimated tokens, under 1,000 for a smaller one. The higher bar for large requests is because a later run on that ~2.3M-token session returned 1,822 output tokens and no findings, which the 1,000 rule accepted, while every call that reviewed it used 13K or more; a small request can be reviewed in fewer tokens. The read is asked again, up to 4 more times (5 attempts), and each retry repeats the audit question at the end of the request, after the events; on the session above, repeating the question got a reviewed answer once out of two tries. The first attempt is sent exactly as before, so a read that returns findings on its first call (as every read of the recall runs did) makes no retry. Retries are paced so that no 60-second window carries more than 4.0M estimated input tokens (SubQ allows 5M a minute, and the estimate runs about 8% under the measured count). The progress lines, the report and `audit.json` (`reads`) show every attempt. If no attempt at the whole session reviews it, the tool says "Savant returned without reviewing the session", never "no findings", writes the report saying so and exits with code 2; a comparison cut that is never reviewed is reported as not reviewed. An answer with no findings at or above the threshold is accepted as a reviewed "no findings".

## Sample report

`docs/sample-report.md` is the Markdown report of the same large-demo run as the screenshot, a separate run after the five above (3 calls, no repair calls, about 4.95M tokens): the invented ~3.17M-token session with five verified findings and none unverified, and the 1M and 200K cuts keeping one each. This run found all five planted violations; the five-run average is 4.0 (range 3 to 5). The session is invented and public-safe. A real session from a public repository is preferred when one can be made public-safe.

## Measured cost and time

| | |
| --- | --- |
| Model | `subq-savant-1.4` (alias `subq-savant-latest`) |
| Pricing | **$0.00** measured; the equivalent at SubQ's published list price is also $0.00, because input, cached input and output are all Free (docs.subq.ai/using-the-api/models, checked 2026-12-18) |
| Recall run, 1.55M fixture | 136–269 s for 3 or 4 calls (whole session, 1M, 200K, and a repair call when needed); about 3.2M tokens, of which 1,684,786 prompt tokens for the whole-session call |
| Recall run, 3.17M fixture | 112–408 s for 3 calls; about 4.95–5.01M tokens, of which 3,433,404 prompt tokens for the whole-session call |
| Five-run experiments | 10 runs, 32 calls, about 40.9M tokens in total, $0.00 |
| Repair run (real session) | 9 audit calls + repairs, 7,599,447 tokens, 48 min, $0.00 |

Token usage comes from the API's `usage` field, not from the estimate.

## How it was built

Built with OMP, running SubQ Savant (`subq-savant-latest`).

## Limits and what it does not check

- The evidence check proves that a cited event exists and that the quote appears in the event, the cited command's own output, a rule file, the diff or the PR text. It does not prove the finding is right.
- Recall is not precision: findings the model missed are invisible in the report.
- The comparison budget applies to the events only. Rules and the diff are sent to every arm, which is why a skipped check or a diff-only change can be found even when its transcript evidence lies outside the cut.
- Relocation requires a unique matching event. A common quote (one real quote appeared in 64 events) stays unverified, with the reason, rather than being attributed to a guess.
- Three transcript formats so far: OMP JSONL, Claude Code JSONL (a project directory's lead session plus its `<session-id>/subagents` transcripts), and Codex rollout JSONL (Codex's daily session files, with subagent sessions linked through `parent_thread_id`). Compressed `.jsonl.zst` rollouts are read with `node:zlib`'s zstd support, which needs Node.js 22.15.0+; no dependency is added. OpenCode and Antigravity parsers are the planned next formats.
- Token estimates are approximate; the API's usage is the measured figure.
- Redaction is pattern-based (API keys, bearer tokens, JWTs, private keys, the home directory). Review any report before publishing it; the tool reports how many redactions it made, never their content.
- The audit reads one request at a time; it does not run your tests or verify the diff against the code beyond the evidence check.
