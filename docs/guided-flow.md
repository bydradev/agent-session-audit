# The guided flow and command-line details

The README's [Quick start](../README.md#quick-start) covers what a new user needs. This page has the rest: the guided start in detail, how consent is typed, what the progress lines, token figures and summary mean, and the flags for scripts.

## The guided start

It requires Node.js 20.3 or later, git 2.30 or later on `PATH` (the audit reads the repository with `git rev-parse --end-of-options`, and the demo builds a small repository with `git init --initial-branch`) and a SubQ API key in `SUBQ_API_KEY`. Without the key it stops before the first question and says how to set it (`--dry-run`, which sends nothing, needs no key).

**A demo session.** Choose quick (about 20K tokens, about 1 minute) or large (about 3.2M tokens with the 1M and 200K comparison, about 4 minutes). The invented session, its repository and its two commits are generated in a fresh temporary directory every time, the audit uses that repository and those commits itself, and the directory is removed afterwards unless you choose to keep it.

**One of my own agent sessions.** It asks, for each CLI it can read (OMP, Claude Code, Codex), before searching that CLI's session folder, says that OpenCode and Antigravity sessions are not supported yet, then lists the sessions largest first, 20 at a time, and asks "57 sessions found, showing the 20 largest. Type a number (1-20) to audit that session, m to show the next 20, or q to quit:".

Under a header row, each row has the date, repository, the estimated size of one request and whether it fits the 4M limit (`fits`, `may not fit` when it is close or too large to estimate, `over`), with a mark (and, on a colour terminal, a coloured size) on those over 1M tokens, which is where reading the whole session matters. The sizes come from reading the listed transcripts with the same parsers the audit uses, before the rules and the diff are added; the exact figure is shown before anything is sent.

For the session you pick it works out the repository and the base and head commits from the session (its working directory, its time span, and the commit hashes and branches the transcript names, each checked against the local repository with git), shows them and asks you to confirm or change them.

When the session is larger than 200K tokens it then asks whether to also compare with shorter reads (the first 1M and 200K tokens, or just the ones the session is larger than), before showing what will be sent, so the preview and "Continue?" cover every call; like "Continue?" it has no default.

A session over the 4M limit with subagent files is not a dead end: it shows the lead session's own size and asks whether to audit the lead session only (typed y, no default) or quit; quitting prints the `--window` and `--lead-only` flags for command-line use.

## Consent: typed, after the question

Before anything is sent it shows what will be sent and asks to continue. For one of your own sessions there is no default: only `y` (or `yes`) typed after the question appears, followed by Enter, sends, and Enter alone asks again; the same goes for the session question, where a number must be typed. The invented demo's "Continue?" defaults to yes.

Lines finished with Enter while no question is open (while the tool is preparing, sending or writing, including while it is busy and not reading the keyboard) are discarded and never answer the next question.

At "Continue?", the session question, "Also compare with shorter reads?" and "Audit the lead session only?" consent means typed after the question appears, on every platform: keys typed before the question without Enter are refused with "Type your answer after the question appears." and the question is asked again with an empty prompt.

On macOS the terminal holds such keys until Enter and they arrive in the same read as the Enter, which is how they are recognised; on Linux they are delivered when the question opens and show up right after the prompt, and any key that arrives within 200 ms of the prompt being drawn counts as typed before it. Each time the prompt is drawn again the 200 ms start again.

At those questions an answer sent as a whole line in one write (a paste, tmux `send-keys`, Emacs shell-mode, some mobile SSH keyboards) is refused on every platform; after the second refusal it says the answer must be typed key by key, and that scripts can pass session files with `--yes` instead (for the demo, `--demo quick|large --yes`). It keeps refusing until a typed answer or Ctrl-C. At "Continue?", "Also compare with shorter reads?" and "Audit the lead session only?" an answer typed within 200 ms of the prompt appearing is discarded too, and the prompt is shown again.

Ctrl-C or Ctrl-D at a question cancels with exit code 130; Ctrl-C during a call stops the run, and a demo's temporary directory is removed either way (also when the terminal is closed or the process is sent SIGTERM).

## Progress and the summary

While it runs, each Savant call gets a line with its elapsed time (a ticking line on a terminal, plain lines in a log):

```text
  Savant calls (sizes: one request, estimated)
  Reading the whole session                  3.17M tokens    done in 2m 41s     5 findings reported
  Reading the first 1M                       1.16M tokens    done in 1m 02s     3 findings reported
  Reading the first 200K                     230K tokens     running 0m 12s
```

A cut's size is a budget for the session's events only: every request adds the rules, the diff and each event's header, so a cut's request is larger than its budget, a little in the demo and much more with a large diff. When the request is more than 25% above the budget, the label names both, as in "Reading the first 200K of the session" (the size column is the request) or "First 200K of the session (676K with rules and diff)" in the summary and reports. When the rules and diff alone exceed a cut, the preview says so in a "Note:" line before "Continue?", and the reports repeat it beside the comparison; the cut is still sent if you continue. Labels are padded so the columns stay put when "(attempt 2 of 5)" is added; on a narrow terminal a long label is shortened with "…" so the size and the running time stay visible.

When you choose a comparison on your own session, the preview also gives a rough "Time:" line: a reviewed read of a real session has taken about 5 to 11 minutes, and size did not predict the time; a read Savant skips comes back in under a minute and is asked again. It comes from four measured reads of real sessions (2026-12-19) and is not shown for the demo, which keeps its own figures.

When it finishes it prints a summary you can read without the report: the findings by type with their severity, how many findings each context size found (as small bars, when the comparison ran), each finding in one or two lines with how far apart its cited events are in the request (shown from 1K tokens apart), the two token figures, the time, the cost and the reasoning effort. Below that, dimmed, it lists what was read and sent (session files and bytes, redactions, the packed request, rules and diff). Then it asks "Open the report in your browser?" and whether to save Markdown, JSON, both or nothing.

## The two token figures

On the terminal both are labelled wherever they appear: the request preview, the progress lines and the comparison bars (whose sizes are one request each, estimated), and the summary.

- **One request, estimated:** the size of one full request (rules, diff and every event), estimated before sending as bytes / 4 × 1.25. This is the figure that has to fit the 4M context; the large demo is 3,165,167.
- **All calls, measured:** the API's own `usage` total across every call of the run, including the comparison cuts and any repair call. With the comparison it adds up three requests, so it is larger than the first figure.

## Finding a session

With no session arguments on a terminal, choosing your own session asks, for each CLI with a transcript parser (OMP, Claude Code, Codex), whether to search that CLI's session folder. Nothing is searched without a yes. After the list of what was found it prints one line: "OpenCode and Antigravity sessions are not supported yet." It finds sessions from file metadata, then reads the rows on screen to estimate their size.

Only those rows are read (a progress line appears when that takes more than a second); a session over 256 MiB is not read and gets a rough size from its file size, marked `~`. An invalid answer is asked again with the valid ones, `q` ends without auditing (exit 0), and finding no sessions ends with a message saying what to try instead.

`--search <cli,...|all>` answers the per-CLI questions from the command line. `all` means OMP, Claude Code and Codex; naming `opencode` or `antigravity` prints the same one line and searches the supported CLIs named (none named: it ends as when no sessions are found). On a terminal the rest is the same as the guided start (pick a session, then confirm or change its repository, base and head); without a terminal it never picks a session: it prints how many sessions each CLI has, then lists every session found, newest first, with its date, CLI, repository, lead file path (the home directory shown as `~`), how many subagent files it has and the folder they are in, reads no transcript for a size estimate, audits nothing and exits 0. To audit one, name its files (the lead file, then any subagent files) with `--yes`, or with `--dry-run` first to see what would be sent. Finding no sessions exits 2.

## The request preview and the token line

Before anything is sent the CLI shows the request (files, events, the reasoning effort, how many calls, rules, diff) and asks to continue; `--yes` skips that. Without a terminal nothing can be asked, so a real session is sent only with `--yes`: without it the run sends nothing, says to re-run with `--yes` (or `--dry-run` to see what would be sent) and exits 2, before any file is read. The invented demo and `--dry-run` need no `--yes`.

The token line leads with the expected total across the planned calls (the whole session and each comparison cut, times `--runs`), then a rough figure if every call needs a repair call (input only; a guide, not a maximum, since a repair prompt's size depends on the quotes it checks), then the size of one request against the limit, then the upper bound if Savant answers without reviewing: up to 5 attempts per read, so up to five times the audit requests and their input tokens.

After the run it prints the summary, then asks whether to open the HTML report in your browser and what to save. `--open` opens it without asking; `--html` writes the file and still asks whether to open it; `--format <md|json|both|none>`, `--out` and `--json` answer both questions without a prompt (the report is not opened). Without a terminal nothing is asked: a real session needs `--yes`, `--search` only lists sessions (see [Finding a session](#finding-a-session)), and it writes both reports unless a flag says otherwise.

## The HTML report

Add `--html [path]` to also write one self-contained HTML report: the session as a strip with each finding's evidence at its token position, the findings, most severe first and filterable by type and severity, with their severity, quoted rule, evidence quotes and the cited event in a collapsible block, what was sent and dropped, the tokens all calls used (measured) as a figure of their own, a table of each read (the whole session and each cut: input and output tokens, time, attempts and repair calls), and, when `--compare` ran, a switch that shows what each cut never read and which findings it lost.

It has inline CSS and one inline script that renders the embedded report data with `textContent` only, under a strict Content-Security-Policy that allows only that script, with no network requests and no external assets.

The HTML, `audit.json` and `audit.md` contain redacted excerpts of the cited events, so they are written readable by you only (mode 0600); review them before sharing. Without a path it goes to a fresh private directory in the OS temp directory as `report-<timestamp>.html`; `--open` opens it in the browser.

## Scripts

Every flag works without the guided start. Without a terminal nothing is asked, so a real session needs `--yes` (the demo and `--dry-run` do not):

```sh
npx github:bydradev/agent-session-audit --demo quick
npx github:bydradev/agent-session-audit \
  "$HOME/.omp/agent/sessions/<project>/<session>.jsonl" \
  --repo . --base main --head HEAD --yes --out audit-report
```

From a clone, `node bin/agent-session-audit.mjs` takes the same arguments. Without a terminal and without arguments it prints how to run it instead of waiting for input. A scripted run writes `audit.md` and `audit.json` and exits 0 (no verified findings), 1 (findings) or 2 (error, a real session without `--yes`, or a session Savant never reviewed).

Add `--compare` for the 1M/200K comparison (largest cut first), `--runs N` to repeat every arm and merge the findings, `--dry-run` to parse and pack without calling Savant, `--keep-demo` to keep the generated demo files, `--quiet` for the one-line summary only, and `--help` for every flag. Colour is used only on a terminal and never when `NO_COLOR` is set.

`--effort <low|high|max>` sets the reasoning effort Savant is asked for (`reasoning_effort` in the request; default `high`). It applies to the guided start too. The request preview shows it as `Effort: high (default)` (or `Effort: max`), and so do the summary, the HTML report's header next to the model and the Markdown report's facts table; `audit.json` records the level as `effort`. The published results in the README were measured at `high`, apart from two `max` calls on one real session, which both answered at once (see the README's [Savant often answers without reviewing](../README.md#savant-often-answers-without-reviewing)); `max` has not been measured on the recall fixtures.
