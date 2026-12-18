# Current work

Dated status for whoever picks this repository up next: work in progress,
decisions and when they were made, and anything deliberately not set up yet.
`AGENTS.md` holds the durable rules; status that can go stale belongs here.

Date each entry, and delete it once it no longer applies.

## In progress

### 2026-12-18: guided CLI, report redesign and recall clean-up

- Merged: the redesigned HTML report (#12) and the guided start with
  progress and a terminal summary (#13).
- In review: the recall follow-up. The fixture no longer gives the auditor
  hints (no marker text, no wording saying it is a test); plants are scored
  by position from `answer-key.json` with `fixtures/recall/score.mjs`; the
  README results were re-run on the cleaned fixtures. Earlier results are
  kept in `docs/recall-history.md` and are not comparable.
- Open choice: plant 3 is scored only as `skipped_check`; the audit prompt's
  `rule_break` definition also fits it. No run so far reported it as a
  `rule_break`.

### 2026-12-16: v0.1 build

- Bootstrapped from `gh-repo-bootstrapper` (`simple`) and installed
  `gh-agent-kit`; Apache-2.0 licence, Node 24, no runtime dependencies.
- Pipeline under construction: OMP transcript parser, event numbering and
  dedupe, redaction, packing, Savant call, evidence check, comparison mode
  and reports. `docs/design.md` is the contract.
- The sample report will audit this repository's own build sessions; the
  recall fixture is the fallback if a session cannot be made public-safe.
