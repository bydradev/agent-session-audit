# Current work

Dated status for whoever picks this repository up next: work in progress,
decisions and when they were made, and anything deliberately not set up yet.
`AGENTS.md` holds the durable rules; status that can go stale belongs here.

Date each entry, and delete it once it no longer applies.

## In progress

### 2026-12-21: consent without a terminal, more redaction, refreshed report

- Merged [#23](https://github.com/bydradev/agent-session-audit/pull/23)
  (`fix!`). Without a terminal, a real session is sent only with `--yes`,
  `--search` lists sessions without auditing one, and programmatic
  `runAudit` callers without a prompter must pass `yes: true` (or
  `dryRun`). The demo, whether run with `--demo` or chosen at the guided
  start, refuses `--pr`, `--pr-file`, `--pr-title`, `--pr-body` and
  `--window`, so it sends only invented content. Redaction now also covers
  GitHub fine-grained, Stripe, npm and Google OAuth keys, Slack webhooks, URL
  passwords, env, JSON and YAML assignments to sensitive names (in any
  case), the labelled AWS secret key, secret headers, `--password`-style
  flags, `curl -u` passwords and the literal value of the run's
  `SUBQ_API_KEY` (8 or more characters), also inside JSON strings such as
  tool-call arguments. New redaction categories: `webhook`, `url_password`,
  `secret_value` and `header`. The README Limits list states the patterns.
  #23 also corrected wording: reports describe a comparison cut as a read
  cut short.
- Merged [#25](https://github.com/bydradev/agent-session-audit/pull/25):
  the README screenshot and `docs/sample-report.md` come from one new
  large-demo run after #23. That run found all five plants; the five-run
  average in the README is unchanged at 4.0.
- Open: [#24](https://github.com/bydradev/agent-session-audit/issues/24),
  redaction of the escaped and deeply nested forms that #23 lists as
  limits instead of handling.
- Open: the Release Please PR for 0.2.0
  ([#5](https://github.com/bydradev/agent-session-audit/pull/5)), which
  carries #23's breaking change. Releasing it is the operator's decision.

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
- `package.json` `engines` is `>=20.3`, matching the README. This is a
  conservative floor, not a measured one: the test suite hangs on Node.js
  20.0.0 (cause not diagnosed) and passes on 20.19; 20.1 and 20.2 are
  untested. `src/subq.mjs` calls `AbortSignal.any` (added in 20.3.0) only when
  a caller passes `signal`, and none does. CI still tests one Node version.

## 2026-12-29 · Agent tooling refresh

The rollout updates the repository's [gh-agent-kit installation](../.github/gh-agent-kit.lock) to [v0.13.0](https://github.com/bydradev/gh-agent-kit/releases/tag/v0.13.0).
The generated agent guidance and title check come from [gh-repo-bootstrapper v0.31.0](https://github.com/bydradev/gh-repo-bootstrapper/releases/tag/v0.31.0).

## 2026-12-29 · Agent tooling follow-up

Adopted [gh-repo-bootstrapper v0.31.6](https://github.com/bydradev/gh-repo-bootstrapper/releases/tag/v0.31.6) for the generated delegation, pull request, review and external verification skills and the PR title check.
