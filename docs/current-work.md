# Current work

Dated status for whoever picks this repository up next: work in progress,
decisions and when they were made, and anything deliberately not set up yet.
`AGENTS.md` holds the durable rules; status that can go stale belongs here.

Date each entry, and delete it once it no longer applies.

## In progress

### 2026-12-16: v0.1 build

- Bootstrapped from `gh-repo-bootstrapper` (`simple`) and installed
  `gh-agent-kit`; Apache-2.0 licence, Node 24, no runtime dependencies.
- Pipeline under construction: OMP transcript parser, event numbering and
  dedupe, redaction, packing, Savant call, evidence check, comparison mode
  and reports. `docs/design.md` is the contract.
- The sample report will audit this repository's own build sessions; the
  recall fixture is the fallback if a session cannot be made public-safe.
