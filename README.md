# agent-session-audit

`agent-session-audit` audits a coding agent's work session with SubQ Savant: it puts the whole session transcript, the repository's agent rules and the final diff in one request and asks where the agent broke a rule or claimed something the transcript does not support. Every finding comes back with event ids and quotes, and a local evidence check marks a finding unverified when its evidence is not in the material that was sent. It is a Node.js CLI with no runtime dependencies, built for sessions far past a small context window.

> Status: v0.1, in development. The sample report and the recall table are provisional.

## How this uses Savant

The audit is one long-context request, not a map-reduce over chunks:

- **What is sent:** the repository's `AGENTS.md`/`CLAUDE.md`/skills, the PR title and body (optional), the final diff, and every conversation event of the session numbered `E000001`, `E000002`, … Tool calls, commands and full tool outputs are kept. Only storage metadata, private reasoning and binary/base64 payloads are dropped, and a byte-identical repeated output becomes a reference to the earlier event instead of a copy.
- **No truncation:** if the estimated tokens plus the response reserve exceed the 4M context, the run stops with exit code 2 and offers two narrowings (`--window <base>..<head>` or `--lead-only`). It never trims silently, and the report says which narrowing was used and how much was left out.
- **Structured output:** Savant returns JSON matching a strict schema (`rule_break`, `overstated_claim`, `skipped_check`, each with severity, the quoted rule, event-id evidence, a missing check and an explanation) through `response_format: json_schema` on `/v1/chat/completions`.
- **Measured size (provisional):** the 3.6M-token recall run packs to ~1.56M estimated tokens in one request; the API counted 1,693,075 prompt tokens for the full call. The estimate is bytes / 4 × 1.25.

### What a small-context run loses

`--compare` repeats the same audit with the transcript cut to 200K and 1M tokens, at event boundaries, and lists which findings each cut lost. On the invented recall fixture (five planted violations), the full transcript verified up to all five plants while the 1M and 200K cuts kept at most 3 and 2 (see the table below). That difference is the point of the project: the audit is only as good as the context it can see.

## Quick start

Requires Node.js 20+ and a SubQ API key in `SUBQ_API_KEY`.

```sh
node bin/agent-session-audit.mjs \
  "$HOME/.omp/agent/sessions/<project>/<session>.jsonl" \
  --repo . --base main --head HEAD \
  --out audit-report
```

That writes `audit-report/audit.md` and `audit-report/audit.json` and exits 0 (no verified findings), 1 (findings) or 2 (error). Add `--compare` for the 200K/1M comparison, `--runs N` to repeat every arm and merge the findings, `--dry-run` to parse and pack without calling Savant, and `--help` for every flag.

### Finding a session

Run it with no session arguments and it asks, per CLI (OMP, Claude Code, Codex, OpenCode, Antigravity), whether to search that CLI's session folder, then lists the runs found: date, repository, size and whether each fits the 4M limit, from file metadata only. Nothing is searched without a yes, and a CLI without a transcript parser is listed as `not yet supported`. `--search <cli,...|all>` answers the same questions from the command line.

Before anything is sent the CLI shows the request (files, events, estimated tokens, rules, diff, whether it fits) and asks to continue; `--yes` skips that. After the run it prints the counts and the top findings, then asks what to save; `--format <md|json|both|none>` and `--out` answer that without a prompt. Without a terminal it does not search, and it writes both reports unless a flag says otherwise.

Add `--html [path]` to also write one self-contained HTML report: findings grouped by type, each with its severity, quoted rule, evidence quotes and the cited event in a collapsible block, plus the header facts and the comparison table when `--compare` ran. It has inline CSS, no scripts and no external assets. Without a path it goes to a fresh private directory in the OS temp directory as `report-<timestamp>.html`; `--open` opens it in the browser.

## Recall fixture

`fixtures/recall/generate.mjs` writes an invented OMP session with five planted violations, a matching repository and a two-commit history, deterministically:

```sh
node fixtures/recall/generate.mjs --out /tmp/recall --tokens 3600000 --seed 7
```

`--tokens` counts raw transcript bytes / 4; the packed transcript is smaller because metadata and reasoning are dropped, so the 3.6M raw run packs to about 1.32M tokens. The README in `fixtures/recall/` documents the five plants.

### Recall results (provisional)

The first three runs, one comparison each, before quotes were required to be exact:

| Run | Full transcript | Cut to 1M | Cut to 200K |
| --- | --- | --- | --- |
| 1 (before the 25% margin) | 4 verified, 1 unverified | 3 kept, 1 lost, 1 extra | 2 kept, 2 lost |
| 2 | 1 verified, 4 unverified | 0 kept, 1 lost, 2 extra | 1 kept, 0 lost |
| 3 | 5 verified, 0 unverified | 3 kept, 2 lost | 0 kept, 5 lost, 2 extra |

Every unverified finding there was later traced to a quote that exists word
for word in a different event than the one cited: the evidence was right, the
event id was wrong. The audit now relocates such a quote to the event that
contains it and marks it "relocated", and the prompt asks for short, exact,
copy-pasted quotes.

Five runs after that change, one comparison each:

| Arm | Plants found per run | Mean | Range |
| --- | --- | ---: | --- |
| Full transcript | 5, 5, 5, 5, 5 | 5.0 | 5–5 |
| Cut to 1M tokens | 4, 5, 5, 4, 5 | 4.6 | 4–5 |
| Cut to 200K tokens | 1, 1, 1, 2, 1 | 1.2 | 1–2 |

No verified finding in any arm or run matched none of the five plants. Only
the full-transcript arm is consistent across all five runs (all five plants
every time); the 1M and 200K cuts range from 4–5 and 1–2, so their results are
not consistent. At this ~1.56M-token transcript the gap against the 1M cut is
small (4.6 against 5.0 mean plants), because most of the session still fits in
1M. Each comparison run sent about 3.18M tokens over three calls
and cost $0.00. Five runs per cell is still a small sample: treat this as
indicative, not a benchmark.

Five more runs on a larger fixture, about 3.2M packed tokens, with the plants
spread from 84K to 2.76M tokens:

| Arm | Plants found per run | Mean | Range |
| --- | --- | ---: | --- |
| Full transcript | 4, 5, 5, 5, 5 | 4.8 | 4–5 |
| Cut to 1M tokens | 1, 1, 1, 1, 1 | 1.0 | 1–1 |
| Cut to 200K tokens | 1, 1, 2, 2, 1 | 1.4 | 1–2 |

At this size the gap is large: the 1M cut found the same single plant in every
run (the first, at 84K tokens) while the full transcript averaged 4.8. No
verified finding matched none of the plants. The 200K arm is not worse than
the 1M arm on average (1.4 against 1.0); with five runs that is noise, and I do
not claim a ranking between the two cuts.

## Sample report

Provisional: the sample report is being prepared for the operator's review and is not committed yet. When it is, it lives at `docs/sample-report.md` with its JSON next to it. It audits an invented, public-safe session (the recall fixture); a real session from a public repository is preferred when one can be made public-safe.

## Measured cost and time

| | |
| --- | --- |
| Model | `subq-savant-1.4` (alias `subq-savant-latest`) |
| Pricing | Free for input, cached input and output (docs.subq.ai, checked 2026-12-16), so the measured cost is **$0.00** |
| Latest recall run | 214 s for three calls (full + 1M + 200K) |
| Tokens | 3,178,298 across all calls: 1,693,075 prompt + 5,179 completion for the full call, the rest in the 1M and 200K calls |
| Five-run experiment | 5 × 3 calls, about 3.18M tokens per run (15.9M in total), 110–330 s per run, $0.00 |

Token usage comes from the API's `usage` field, not from the estimate.

## Limits and what it does not check

- The evidence check proves that a cited event exists and that the quote appears in the event, a rule file, the diff or the PR text. It does not prove the finding is right.
- Recall is not precision: findings the model missed are invisible in the report.
- Three transcript formats so far: OMP JSONL, Claude Code JSONL (a project directory's lead session plus its `<session-id>/subagents` transcripts), and Codex rollout JSONL (Codex's daily session files, with subagent sessions linked through `parent_thread_id`). Compressed `.jsonl.zst` rollouts are read with `node:zlib`'s zstd support, which needs Node.js 22.15.0+; no dependency is added. OpenCode and Antigravity parsers are the planned next formats.
- Token estimates are approximate; the API's usage is the measured figure.
- Redaction is pattern-based (API keys, bearer tokens, JWTs, private keys, the home directory). Review any report before publishing it; the tool reports how many redactions it made, never their content.
- The audit reads one request at a time; it does not run your tests or verify the diff against the code beyond the evidence check.
