# agent-session-audit

`agent-session-audit` audits a coding agent's work session with SubQ Savant: it puts the whole session transcript, the repository's agent rules and the final diff in one request and asks where the agent broke a rule or claimed something the transcript does not support. Every finding comes back with event ids and quotes, and a local evidence check marks a finding unverified when its evidence is not in the material that was sent. It is a Node.js CLI with no runtime dependencies, built for sessions far past a small context window.

## Result

| Arm | Plants found per run | Mean | Range |
| --- | --- | ---: | --- |
| Full transcript | 4, 5, 5, 5, 5 | 4.8 | 4–5 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 |
| Cut to 200K tokens | 1, 1, 2, 2, 1 | 1.4 | 1–2 |

On a ~3.2M-token session the full transcript found most of the five planted violations while both cuts found far fewer; the 200K mean sitting slightly above the 1M mean is within run-to-run variation, and five runs cannot rank the two cuts. [Full results and limits](#recall-results).

## How this uses Savant

The audit is one long-context request, not a map-reduce over chunks:

- **What is sent:** the repository's `AGENTS.md`/`CLAUDE.md`/skills, the PR title and body (optional), the final diff, and every conversation event of the session numbered `E000001`, `E000002`, … Tool calls, commands and full tool outputs are kept. Only storage metadata, private reasoning, binary/base64 payloads, the CLI's display copies of tool results, provider replay copies and the records' own structure (ids, timestamps, usage counters) are dropped, and a byte-identical repeated output becomes a reference to the earlier event instead of a copy. The report accounts for every byte of the transcript files. Secrets and the home directory are redacted from every section before packing, and the report gives counts, never their content.
- **No truncation:** if the estimated tokens plus the response reserve exceed the 4M context, the run stops with exit code 2 and offers two narrowings (`--window <base>..<head>` or `--lead-only`). It never trims silently, and the report says which narrowing was used and how much was left out.
- **Structured output:** Savant returns JSON matching a strict schema (`rule_break`, `overstated_claim`, `skipped_check`, each with severity, the quoted rule, event-id evidence, a missing check and an explanation) through `response_format: json_schema` on `/v1/chat/completions`. Responses are streamed, because a non-streaming 1.4M-token request was cut after about five minutes.
- **Measured size:** the two recall fixtures pack to about 1.56M and 3.18M estimated tokens in one request (from 3.6M and 7.3M raw transcript tokens), and a real six-file session packs to 1,408,003. The estimate is bytes / 4 × 1.25; the API's `usage` is the measured figure (for example 1,693,075 prompt tokens for one 1.56M-estimate call).
- **Evidence, not just output:** each cited event id must exist, each quote must appear in the cited event, a rule file, the diff or the PR text, and a named missing check must really be absent. A quote found word for word in exactly one other event is relocated and marked; several matches leave the finding unverified with the reason, and one repair call then asks Savant for a longer exact quote (`--no-repair` disables it).

### What a small-context run loses

`--compare` repeats the same audit with the transcript cut to 200K and 1M tokens, at event boundaries, and lists which findings each cut lost. A cut's finding counts as the same when it has the same type and rule and cites at least one of the same events, so a cut that quotes another line of the same break first still keeps it, while two separate breaks of one rule stay two findings, even when quoted with the same text. On the invented recall fixtures the full transcript verified all five planted violations in most runs while the cuts kept far fewer (tables below). That difference is the point of the project: the audit is only as good as the context it can see. The budget applies to the events only: the rules and the diff are identical in every arm.

## Quick start

Requires Node.js 20+ and a SubQ API key in `SUBQ_API_KEY`.

The demo generates an invented fixture and audits it; it measured 76 s and five verified findings:

```sh
node fixtures/recall/generate.mjs --out /tmp/demo --tokens 40000 --seed 7 \
 && node bin/agent-session-audit.mjs /tmp/demo --repo /tmp/demo/repo \
    --base $(git -C /tmp/demo/repo rev-list --max-parents=0 HEAD) \
    --head $(git -C /tmp/demo/repo rev-parse HEAD) --out /tmp/demo-report
```

For a real session:

```sh
node bin/agent-session-audit.mjs \
  "$HOME/.omp/agent/sessions/<project>/<session>.jsonl" \
  --repo . --base main --head HEAD \
  --out audit-report
```

Both write `audit.md` and `audit.json` and exit 0 (no verified findings), 1 (findings) or 2 (error). Add `--compare` for the 200K/1M comparison, `--runs N` to repeat every arm and merge the findings, `--dry-run` to parse and pack without calling Savant, and `--help` for every flag.

### Finding a session

Run it with no session arguments and it asks, per CLI (OMP, Claude Code, Codex, OpenCode, Antigravity), whether to search that CLI's session folder, then lists the runs found: date, repository, size and whether each fits the 4M limit, from file metadata only. Nothing is searched without a yes, and a CLI without a transcript parser is listed as `not yet supported`. `--search <cli,...|all>` answers the same questions from the command line.

Before anything is sent the CLI shows the request (files, events, estimated tokens, rules, diff, whether it fits) and asks to continue; `--yes` skips that. After the run it prints the counts and the top findings, then asks what to save; `--format <md|json|both|none>` and `--out` answer that without a prompt. Without a terminal it does not search, and it writes both reports unless a flag says otherwise.

Add `--html [path]` to also write one self-contained HTML report: the session as a strip with each finding's evidence at its token position, the findings with their severity, quoted rule, evidence quotes and the cited event in a collapsible block, what was sent and dropped, and, when `--compare` ran, a switch that shows what each cut never read and which findings it lost. It has inline CSS and one inline script that renders the embedded report data with `textContent` only, under a strict Content-Security-Policy that allows only that script, with no network requests and no external assets. The HTML, `audit.json` and `audit.md` contain redacted excerpts of the cited events, so they are written readable by you only (mode 0600); review them before sharing. Without a path it goes to a fresh private directory in the OS temp directory as `report-<timestamp>.html`; `--open` opens it in the browser.

## Recall fixture

`fixtures/recall/generate.mjs` writes an invented OMP session with five planted violations, a matching repository and a two-commit history, deterministically:

```sh
node fixtures/recall/generate.mjs --out /tmp/recall --tokens 3600000 --seed 7
```

`--tokens` counts raw transcript bytes / 4; the packed transcript is smaller because metadata and reasoning are dropped, so the 3.6M raw run packs to about 1.56M tokens. The README in `fixtures/recall/` documents the five plants.

### Recall results

Earlier recall runs, before quotes were required to be exact, are in [docs/recall-history.md](docs/recall-history.md).

Five runs with exact-quote prompting and relocation, one comparison each:

| Arm | Plants found per run | Mean | Range |
| --- | --- | ---: | --- |
| Full transcript | 5, 5, 5, 5, 5 | 5.0 | 5–5 |
| Cut to 1M tokens | 4, 5, 5, 4, 5 | 4.6 | 4–5 |
| Cut to 200K tokens | 1, 1, 1, 2, 1 | 1.2 | 1–2 |

No verified finding in any arm or run matched none of the five plants. Only the full-transcript arm is consistent across all five runs (all five plants every time); the 1M and 200K cuts range from 4–5 and 1–2, so their results are not consistent. At this ~1.56M-token transcript the gap against the 1M cut is small (4.6 against 5.0 mean plants), because most of the session still fits in 1M. Each comparison run sent about 3.18M tokens over three calls and cost $0.00. Five runs per cell is still a small sample: treat this as indicative, not a benchmark.

On the 3.2M fixture (table at the top), the 1M cut found the same single plant in every run - the first, at 84K tokens - while the full transcript averaged 4.8, and no verified finding matched none of the plants.

One plant can be found without the transcript beyond the cut: plant 3 is a skipped check, so the rule (always sent) plus the absence of the command from the cut's event list is enough. The cuts' extra findings are therefore not proof that a smaller context saw more of the session.

## Real sessions

The same OMP session from work on the public `gh-agent-kit` repository, audited several ways:

| Input | Runs | Verified | Unverified | Tokens | Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Lead session only | 3 | 16 | 7 | 2,415,231 | 41 min |
| Lead + 5 subagents | 1 | 4 | 2 | 2,626,720 | 19 min |
| Lead + 5 subagents | 3 | 0 | 3 | 7,666,078 | 72 min |
| Lead + 5 subagents, with the repair call | 3 | 2 | 1 | 7,599,447 | 48 min |

These vary a lot between invocations: the same session produced 0, 2 and 4 verified findings. A single audit samples the model once, which is why `--runs N` merges findings and records how many runs reported each. The cuts produced findings the full run did not verify (7 at 200K and 3 at 1M in the repair run); a real session has no answer key, so "lost" and "extra" can reflect run-to-run variation, not only what a cut missed. The 16 was a union over three runs of the lead file; 2 of the 4 findings from the single full run appear in it. Why three merged runs verified nothing where one run verified four: merging keeps every finding that verified in any run (tests prove it), and per-run data was not retained, so the difference is run-to-run model variance plus the single-match ambiguity rule - not a fault that is now fixed, and not attributed run by run.

## Sample report

`docs/sample-report.md` is the audit of the recall fixture from an earlier run (all five plants verified, none unverified), an invented and public-safe session. A real session from a public repository is preferred when one can be made public-safe.

## Measured cost and time

| | |
| --- | --- |
| Model | `subq-savant-1.4` (alias `subq-savant-latest`) |
| Pricing | **$0.00** measured; the equivalent at SubQ's published list price is also $0.00, because input, cached input and output are all Free (docs.subq.ai/using-the-api/models, checked 2026-12-16) |
| Latest recall run | 214 s for three calls (full + 1M + 200K) |
| Tokens | 3,178,298 across all calls: 1,693,075 prompt + 5,179 completion for the full call, the rest in the 1M and 200K calls |
| Five-run experiment | 5 × 3 calls, about 3.18M tokens per run (15.9M in total), 110–330 s per run, $0.00 |
| Repair run (real session) | 9 audit calls + repairs, 7,599,447 tokens, 48 min, $0.00 |

Token usage comes from the API's `usage` field, not from the estimate.

## How it was built

Built with OMP, running SubQ Savant (`subq-savant-latest`).

## Limits and what it does not check

- The evidence check proves that a cited event exists and that the quote appears in the event, a rule file, the diff or the PR text. It does not prove the finding is right.
- Recall is not precision: findings the model missed are invisible in the report.
- The comparison budget applies to the events only. Rules and the diff are sent to every arm, which is why a skipped check or a diff-only change can be found even when its transcript evidence lies outside the cut.
- Relocation requires a unique matching event. A common quote (one real quote appeared in 64 events) stays unverified, with the reason, rather than being attributed to a guess.
- Three transcript formats so far: OMP JSONL, Claude Code JSONL (a project directory's lead session plus its `<session-id>/subagents` transcripts), and Codex rollout JSONL (Codex's daily session files, with subagent sessions linked through `parent_thread_id`). Compressed `.jsonl.zst` rollouts are read with `node:zlib`'s zstd support, which needs Node.js 22.15.0+; no dependency is added. OpenCode and Antigravity parsers are the planned next formats.
- Token estimates are approximate; the API's usage is the measured figure.
- Redaction is pattern-based (API keys, bearer tokens, JWTs, private keys, the home directory). Review any report before publishing it; the tool reports how many redactions it made, never their content.
- The audit reads one request at a time; it does not run your tests or verify the diff against the code beyond the evidence check.
