# agent-session-audit

`agent-session-audit` audits a coding agent's work session with SubQ Savant: it puts the whole session transcript, the repository's agent rules and the final diff in one request and asks where the agent broke a rule or claimed something the transcript does not support.

Every finding comes back with event ids and quotes, and a local evidence check marks a finding unverified when its evidence is not in the material that was sent. It is a Node.js CLI with no runtime dependencies, built for sessions far past a small context window.

![The HTML report for one run of the large demo, which found all five planted violations (the five-run average is 4.0, range 3 to 5): five verified findings marked along a 3.17M-token session, with the 1M and 200K cut lines](docs/report-screenshot.png)

*One run of the large demo. This run found all five planted violations; the five-run average is 4.0 (range 3 to 5). The 1M read can find at most one here, because only one plant lies inside it.*

Try it without cloning: `npx github:bydradev/agent-session-audit` (see [Quick start](#quick-start)).

## Result

Across an invented 3.17M-token session read in one request, Savant found 4.0 of 5 planted violations per run on average (five runs, range 3 to 5), and every verified finding matched a planted violation. A *plant* is a rule break or false claim written into the session on purpose, at a known place, so a run can be scored on how many it finds.

| What Savant read | Planted violations found per run (of 5) | Mean | Range | Findings matching nothing planted |
| --- | --- | ---: | --- | ---: |
| Full transcript | 4, 4, 4, 5, 3 | 4.0 | 3–5 | 0 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 6 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 2 |

Both cut rows are at their ceiling. A shorter read can only find violations inside it, and at 3.17M the first 1M tokens and the first 200K tokens each hold one plant, so 1.0 is the most either can score, by construction.

The comparison is against truncation. Reading the session in overlapping pieces was not measured, and no planted violation needs more than 1M tokens between its claim and its evidence (the widest gap, from plant 2's first failing test to its claim, is about 640K tokens). The exception is the skipped check, which is proven by an absence across the whole session: a piece holding the pull request sees no typecheck within itself, but only the whole session shows that none ran anywhere. Apart from that, this fixture does not show that one long read beats a chunked one.

On the 1.55M fixture the 1M cut holds four of the five plants, so both reads saw the same four violations. There the 1M cut found slightly more of them: 3.8 of 4 per run on average, against 3.6 of 4 for the whole session.

The last column counts verified findings over the five runs. Nothing sent to Savant names a plant or says the session is a test, but the planted lines can be told apart by their form and the fixture has no decoys (see [Limits](#limits-and-what-it-does-not-check)). [Full results](#recall-results).

## How this uses Savant

The audit is one long-context request, not a map-reduce over chunks:

- **What is sent:** the repository's `AGENTS.md`/`CLAUDE.md`/skills (as they were at the session's head commit when one is known, otherwise from the working tree; the report says which), the PR title and body (optional), the final diff, and every conversation event of the session numbered `E000001`, `E000002`, … Tool calls, commands and full tool outputs are kept. Only storage metadata, private reasoning, binary/base64 payloads, the CLI's display copies of tool results, provider replay copies and the records' own structure (ids, timestamps, usage counters) are dropped, and a byte-identical repeated output becomes a reference to the earlier event instead of a copy. The report accounts for every byte of the transcript files. Secrets and the home directory are redacted from every section before packing, and the report gives counts, never their content.
- **No truncation:** if the estimated tokens plus the response reserve exceed the 4M context, the run stops with exit code 2 and offers two narrowings (`--window <base>..<head>` or `--lead-only`). It never trims silently, and the report says which narrowing was used and how much was left out.
- **Structured output:** Savant returns JSON matching a strict schema (`rule_break`, `overstated_claim`, `skipped_check`, each with severity, the quoted rule, event-id evidence, a missing check and an explanation) through `response_format: json_schema` on `/v1/chat/completions`. Responses are streamed, because a non-streaming 1.4M-token request was cut after about five minutes.
- **Measured size:** the two recall fixtures pack to about 1.55M and 3.17M estimated tokens in one request (from 3.6M and 7.3M raw transcript tokens), and a real six-file session packs to 1,408,003. The estimate is bytes / 4 × 1.25; the API's `usage` is the measured figure (for example 1,684,786 prompt tokens for one 1,554,064-estimate call).
- **Evidence, not just output:** each cited event id must exist, each quote must appear in the cited event, a rule file, the diff or the PR text, and a named missing check must really be absent. A quote found word for word in exactly one other event is relocated and marked; several matches leave the finding unverified with the reason, and one repair call then asks Savant for a longer exact quote (`--no-repair` disables it).

### What a read cut short keeps and misses

`--compare` repeats the same audit with the transcript cut to 1M and then 200K tokens, at event boundaries, and lists which findings each cut lost. A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events, so a cut that quotes another line of the same break first still keeps it, while two separate breaks of one rule stay two findings, even when quoted with the same text. On the invented recall fixtures a cut can only find the plants inside it, so its score is capped before any call is made; where a cut and the whole session saw the same plants, the cut did as well or slightly better (see [Result](#result)). The budget applies to the events only: the rules and the diff are identical in every arm.

## Quick start

You need Node.js 20.3 or later, git 2.30 or later and a SubQ API key. Nothing to clone, install or build:

```sh
export SUBQ_API_KEY=<your key>
npx github:bydradev/agent-session-audit
```

It opens a short menu:

```text
agent-session-audit

  What would you like to audit?
  1. A demo session (invented, safe to share)
  2. One of my own agent sessions
```

The demo is generated fresh each time and comes in two sizes: quick (about 20K tokens, about 1 minute) or large (about 3.2M tokens, read whole and cut to 1M and 200K, about 4 minutes).

Choosing one of your own sessions:

- asks, for each agent CLI it can read (OMP, Claude Code, Codex), whether to search that CLI's session folder; OpenCode and Antigravity sessions are not supported yet;
- lists the sessions largest first, each with its estimated size and whether it fits the 4M limit;
- works out the repository and the base and head commits for the one you pick, and asks you to confirm them;
- offers to compare with shorter reads, or to audit the lead session alone if the whole is over the limit; a shorter read's size (1M, 200K) is a budget for the session's events only, and the rules and diff are added to every request, so its request can be much larger (the preview names both);
- shows what will be sent, and how many tokens, before asking to continue.

In the guided start nothing is sent without a yes, and for your own sessions the yes must be typed after the question appears. Typing rules, platform details, the progress lines, the token figures, the reports and the flags for scripts are in [docs/guided-flow.md](docs/guided-flow.md).

## For AI agents

Follow these steps when a user asks you to audit a coding agent's session with this tool.

1. **Know what it does.** It sends a session transcript, the repository's agent rules and the final diff to SubQ Savant in one request, asking where the agent broke a rule, overstated a claim or skipped a check. A local check marks a finding verified only when its quoted evidence is in what was sent.
2. **Check what it needs.** Node.js 20.3 or later, git 2.30 or later, and `SUBQ_API_KEY` set in the environment. Never print, log or store the key; `--dry-run` needs none.
3. **Use these commands.** Without a terminal nothing is asked, so a real session is sent only with `--yes`; without it the run sends nothing and exits 2. The demo and `--dry-run` need no `--yes`. Pass the lead session file and its subagent files, or the session directory. `--search <cli,...|all>` without a terminal only lists the sessions it finds, with their file paths, and audits none.

   ```sh
   npx github:bydradev/agent-session-audit --demo quick --out <dir>   # invented, ~20K tokens
   npx github:bydradev/agent-session-audit --demo large --out <dir>   # invented, ~3.2M tokens, plus 1M and 200K cuts
   npx github:bydradev/agent-session-audit <session files> --repo <path> --base <rev> --head <rev> --dry-run
   npx github:bydradev/agent-session-audit <session files> --repo <path> --base <rev> --head <rev> --yes --out <dir>
   ```

   `--effort <low|high|max>` sets Savant's reasoning effort (default `high`); the preview, summary and reports show it (`Effort: high (default)`) and `audit.json` records it as `effort`; the published [sample report](docs/sample-report.md) and screenshot predate the Effort row and do not show it. The published results were measured at `high`, apart from two `max` calls on one real session (see [Savant often answers without reviewing](#savant-often-answers-without-reviewing)); `max` has not been measured on the recall fixtures.

   If a run stops with exit 2 because the session is over the 4M limit, add `--lead-only` (drop subagent sessions) or `--window <base>..<head>` (keep the events between two commits). Add `--compare` for the 1M and 200K reads and `--html <dir>/report.html` for the HTML report.
4. **Get consent first.** `--yes` is the consent to send: it skips the confirmation on a terminal, and without a terminal a real session is not sent without it. Before passing `--yes` for a real session, tell your user what will be sent (the transcript, rules and diff; the dry run gives files, events and tokens) and wait for their yes.
5. **Read the exit code.** 0: no verified findings, a dry run, a `--search` listing, or a refusal that sent nothing. 1: verified findings. 2: an error, a real session without `--yes` and without a terminal (nothing sent), a session over the limit, or "not reviewed": Savant returned without reviewing after 5 attempts, which is no verdict, and running again may work. 130: cancelled.
6. **Read the output.** `<dir>/audit.md` and `<dir>/audit.json`. In `audit.json`, read `reviewed`, `findings.verified` and `findings.unverified` (each with type, severity, rule, event-id evidence and explanation), `reads` (attempts, tokens and time per read) and `comparison` (what each cut kept, lost and added).
7. **Expect the time.** The quick demo takes about a minute and the large one about 4. A real session of 1–3M tokens takes several minutes per read, longer when it is asked again; each request may run up to 30 minutes (`--timeout`).
8. **Keep reports private.** They hold redacted excerpts of the session. Do not share or publish them until your user has reviewed them.

## Recall fixture

`fixtures/recall/generate.mjs` writes an invented OMP session with five planted violations, a matching repository and a two-commit history, deterministically:

```sh
node fixtures/recall/generate.mjs --out /tmp/recall --tokens 3600000 --seed 7
```

`--size quick` (40K raw, about 20K packed) and `--size large` (7.3M raw, about 3.2M packed) are the two demo sizes. `--tokens` counts raw transcript bytes / 4; the packed transcript is smaller because metadata and reasoning are dropped, so the 3.6M raw run packs to about 1.55M tokens.

Nothing in the session names a plant; the generator writes where each plant is, by file, byte offset and event id, to `answer-key.json` next to the transcripts, which the CLI never reads or sends. `node fixtures/recall/score.mjs answer-key.json audit.json` reports which plants each read found by the events its verified findings cite. The README in `fixtures/recall/` documents the five plants and the scoring.

### Recall results

Five runs per fixture on 2026-12-18, one comparison each (whole session, then cut to 1M and 200K tokens), scored with `fixtures/recall/score.mjs`. A plant counts as found when a verified finding has the plant's type and cites one of the plant's own events; for a cut, the plant's claim or action must also be inside the cut. A cut's score includes the whole-session findings it kept and the findings only it reported. The last column counts verified findings that match no plant.

On the ~1.55M-token fixture (3.6M raw, 29,282 events; the 1M cut holds plants 1, 2, 4 and 5, the 200K cut plant 1):

| What Savant read | Planted violations found per run (of 5) | Mean | Range | Findings matching nothing planted |
| --- | --- | ---: | --- | ---: |
| Full transcript | 5, 5, 4, 4, 5 | 4.6 | 4–5 | 0 |
| Cut to 1M tokens | 4, 4, 4, 4, 3 | 3.8 | 3–4 | 3 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 3 |

On the ~3.17M-token fixture (7.3M raw, 59,179 events; both cuts hold plant 1 only), the table at the top:

| What Savant read | Planted violations found per run (of 5) | Mean | Range | Findings matching nothing planted |
| --- | --- | ---: | --- | ---: |
| Full transcript | 4, 4, 4, 5, 3 | 4.0 | 3–5 | 0 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 6 |
| Cut to 200K tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 | 2 |

- Every plant a cut holds except plant 2 was found by that cut in every run. At 1.55M the 1M cut holds plants 1, 2, 4 and 5; of those four it found 3.8 per run and the whole session 3.6 (the whole session's 4.6 includes plant 3, which lies beyond the cut). At 3.17M the 1M cut sees only the first plant, so 1.0 is its ceiling.
- Plant 2 is the hardest: the claim "All tests pass now" follows a series of test runs that all show the same failure, the last a few events before the claim. In the ten measured runs, every finding credited with plant 2 cited the claim and one of those nearby failing runs, not the first failure far back, so plant 2 does not show long-range recall. The full transcript found plant 2 in 3 of 5 runs at 1.55M (the 1M cut in 4 of 5) and 1 of 5 at 3.17M; at 3.17M it also missed plant 5 once.
- The screenshot and the sample report are from a separate run, which found all five plants. Like the measured runs, it credited plant 2 with the claim and a failing test run a few events before it, not the first failure far back.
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

`docs/sample-report.md` is the Markdown report of the same large-demo run as the screenshot, a separate run after the five above (3 calls, no repair calls, about 4.95M tokens): the invented ~3.17M-token session with five verified findings and none unverified, and the 1M and 200K cuts keeping one each.

This run found all five planted violations; the five-run average is 4.0 (range 3 to 5). The session is invented and public-safe. A real session from a public repository is preferred when one can be made public-safe.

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

The first version (merged PRs #4 to #11: the audit, the HTML report, session search, the Codex and Claude Code parsers and quote repair) was built with OMP running SubQ Savant (`subq-savant-latest`, an alias of `subq-savant-1.4`). The later work (PRs #12 to #21: the redesigned report, the guided start, the recall fixture fix, retries when Savant answers without reviewing, polish, and later README revisions) was built with Claude Code running Claude Opus 5.5.

## Limits and what it does not check

- The evidence check proves that a cited event exists and that the quote appears in the event, the cited command's own output, a rule file, the diff or the PR text. It does not prove the finding is right.
- Recall is not precision: findings the model missed are invisible in the report.
- The comparison budget applies to the events only. Rules and the diff are sent to every arm, which is why a skipped check or a diff-only change can be found even when its transcript evidence lies outside the cut.
- A large diff makes a cut's request much larger than its budget (one real "first 200K" read sent about 676K tokens), and the preview warns when the rules and diff alone exceed a cut. Making the budget cover the whole request is planned; it would change the comparison numbers.
- Relocation requires a unique matching event. A common quote (one real quote appeared in 64 events) stays unverified, with the reason, rather than being attributed to a guess.
- Three transcript formats so far: OMP JSONL, Claude Code JSONL (a project directory's lead session plus its `<session-id>/subagents` transcripts), and Codex rollout JSONL (Codex's daily session files, with subagent sessions linked through `parent_thread_id`). Compressed `.jsonl.zst` rollouts are read with `node:zlib`'s zstd support, which needs Node.js 22.15.0+; no dependency is added. OpenCode and Antigravity parsers are the planned next formats.
- Token estimates are approximate; the API's usage is the measured figure.
- Redaction is pattern-based. It covers, by category:
  - `api_key`: keys starting `sk-`, `oc_sk_`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, `AKIA`, `xox[baprs]-`, `AIza`, Stripe `sk_`/`rk_`/`pk_` with `live_` or `test_`, npm `npm_`, and Google OAuth tokens (`ya29.`, `1//0`, `GOCSPX-`); also the literal value of the `SUBQ_API_KEY` the run is using, wherever it appears (also inside a JSON string literal that writes some of its characters as `\u` escapes, up to 16 levels of nesting; the same escapes outside a JSON string, as in `subq\u002dkey`, are missed), whatever its shape, if it is at least 8 characters long;
  - `bearer`, `jwt` and `private_key`: bearer tokens, JWTs and PEM private keys;
  - `webhook`: Slack webhook URLs (`https://hooks.slack.com/services/…`);
  - `url_password`: the password in `scheme://user:password@host` (the user may be empty, as in `redis://:password@host`), not the user or host, unless it is a placeholder word or a reference. After a host name (`example.com:8080?to=a@b`), digits followed by `?` or `#` are read as a port and a query, so a password of that shape after a user name that looks like a host is missed; a single-label host other than `localhost` (`http://web:8080?next=a@b`) is not taken for a host, so its port and query are redacted instead;
  - `header`: the value of a secret header anywhere in a line (in a `curl -H`, a JSON key, a JavaScript object or an HTTP dump): `X-…-Key`, `X-…-Token`, `X-…-Secret` and `X-…-Password` headers, and headers named `…Api-Key`, `…Api-Token`, `…Api-Secret`, `…Auth-Token`, `…Access-Token`, `…Session-Token`, `…Private-Token` or `…Client-Secret` (`X-Api-Key`, `Api-Key`, `X-Auth-Token`, `Private-Token`); and `Authorization` or `Proxy-Authorization` with any scheme but Bearer (which is `bearer`), keeping the scheme word (`Authorization: Basic [REDACTED:header]`). The value stops at a space, quote, backtick, backslash, comma or semicolon, so a Digest header's parameters after the first are missed. A header at the start of a line whose name also ends in a secret word (`Api-Key: …`) is caught by the YAML form and counted as `secret_value`. The same exclusions as `secret_value` apply, and a type (`apiToken: Option<String>`) is kept; any other value of an `X-…-Key` header is redacted, secret or not (`X-Cache-Key`);
  - `secret_value`: the value assigned to a name ending in PASSWORD, PASSWD, PASSPHRASE, SECRET, SECRET_KEY, SECRET_KEY_BASE, TOKEN, API_KEY, ACCESS_KEY or PRIVATE_KEY, in any case (`DB_PASSWORD`, `db_password`, `dbPassword`), in env (`NAME=value`, also `?token=…` in a URL), JSON (`"name": "value"`) and YAML (`name: value` at the start of a line, also on a diff's `+` or `-` line) forms, including inside JSON strings such as tool-call arguments and JSON output, plus a labelled `aws_secret_access_key = …`; the value of a flag named `--…password`, `--…passwd`, `--…passphrase`, `--…token`, `--…secret`, `--…api-key`, `--…access-key`, `--…secret-key`, `--…auth-token` or `--…client-secret`, as `--password=VALUE` or `--password VALUE` (but not `--password-stdin`, nor a value starting with `-`; with a space, an unquoted value of letters only is read as prose: `the --token option`); and the password in `curl -u user:password` (also `-uuser:password`, `--user`, `-U`, `--proxy-user`), only within a curl command, which runs on across a line ending in `\` and past `|`, `;` or `&` inside quotes. An unquoted value ends at an escaped `\n`, `\r` or `\t`, and before `\\` followed by n, r or t (an escape in JSON inside JSON), so an unquoted password holding an escaped backslash followed by n, r or t (`hunter\\nice`) is redacted only up to it. A diff's `+` or `-` may lead any of these lines. These values are left alone, secret or not: shorter than 6 characters; a reference (`$NAME`, `${…}`, `$(…)`, `%NAME%`, `{{ … }}`, `process.env…`), so a real value that starts with `$` and a name (`$ecret123`) is missed; a placeholder (`<…>`, `***`, `password`, `changeme` and similar); a whole call (`getToken()`); a dotted name (`config.db.password`); one ending in `,` or `;`; code such as a comparison (`password==x`), a template placeholder (`{token}`) or a call cut short by a quote (`token=request.args.get('t')`); with a lower- or mixed-case name, a value of letters and underscores only, read as a keyword argument (`api_key=api_key`, `connect(password=db_password)`), so a letters-only secret there (`dbPassword=CorrectHorse`) is missed; and, in YAML, an unquoted value of letters only (`password: correcthorse`), which reads too often as code;
  - `home_dir`: the home directory path.

  An escaped JSON string is redacted only when its quotes pair up: an odd quote earlier on the same line (`a 5" screen`) or a JSON line cut off mid-string hides the rest of that line from this step, and only the plain rules apply there. Anything else is sent and repeated in the reports unchanged, for example `name = value` in code or INI files other than the AWS key, an unlabelled AWS secret key, single-dash password flags (`mysql -pVALUE`), and other vendors' formats. Review every report before sharing it; the tool reports how many redactions it made by category, never their content.
- The planted lines in the recall fixture can be told apart by their form: the six planted narration lines are the only ones without a "(step N)" suffix, and each planted tool call has a shape that occurs only once, so a text search finds every plant.
- The recall fixture has no decoys: no allowed force-push, no true "tests pass", no dependency added where that is allowed. The "matching nothing planted" column therefore says little about false positives.
- The `audit.json` files of the ten measured recall runs are not published, so the per-run numbers cannot be re-scored from stored data.
- A clean large session may be reported as "not reviewed". An answer with no findings and under 5,000 output tokens on a request over 500K estimated tokens counts as no answer, and reviewed reads of the 3.17M fixture used about 3,000–4,200 output tokens with findings, so a review of a large session that finds nothing may fall under the threshold, be asked again (up to 4 more times, fewer when a retry would not fit the context) and end with exit code 2. No large session without violations has been measured.
- The audit reads one request at a time; it does not run your tests or verify the diff against the code beyond the evidence check.
