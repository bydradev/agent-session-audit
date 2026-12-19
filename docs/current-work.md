# Current work

Dated status for whoever picks this repository up next: work in progress,
decisions and when they were made, and anything deliberately not set up yet.
`AGENTS.md` holds the durable rules; status that can go stale belongs here.

Date each entry, and delete it once it no longer applies.

## In progress

### 2026-12-19: claims corrected after an independent review

- Merged through #21: the redesigned report, the guided start, the recall
  fixture clean-up (plants scored by position with
  `fixtures/recall/score.mjs`), retries when Savant answers without
  reviewing, and the shorter-read preview. Earlier recall results are in
  `docs/recall-history.md` and are not comparable.
- The README's Result section now says the cut rows are a ceiling by
  construction, that no overlapping-pieces read was measured, and what the
  fixture cannot show (plants told apart by form, no decoys, no stored run
  data). The underlying fixes (fixture shape, decoys, published run data, the
  output-token threshold for clean large sessions) are not done.
- Open choice: plant 3 is scored only as `skipped_check`; the audit prompt's
  `rule_break` definition also fits it. No run so far reported it as a
  `rule_break`.
- `package.json` `engines` is `>=20.3`, matching the README: the suite needs
  `AbortSignal.any`, added in Node.js 20.3.0. CI still tests one Node version.
