---
name: fresh-eyes-review
description: Use before completing substantial work, readying a branch or PR for review, or handling review findings.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=9a4304550d1df0c4b947e8c5bdc55df09566d29379d62f8b48dfb70c7bf02483 -->

# Independent fresh-eyes review

## When review is required

Treat behaviour, interfaces, data, migrations, dependencies, permissions,
CI, releases, generated output and agent rules as substantial. Include
cross-cutting edits and any change with uncertain impact.

- Dependabot PRs always require independent review.
- For Release Please, verify the bot author and full diff. Check the
  proposed version, changelog, scope and release consequences yourself.
  Only routine Release Please PRs containing exclusively generated release
  metadata are exempt from independent review. Require review if unsure.
  All other checks and authorization requirements still apply.
- For other work, only isolated, low-risk edits such as typo fixes can
  skip independent review, and only where repository rules allow it.

Use another agent or person. A separate agent may use the same harness
and model. Prefer stronger reasoning and another model family when available.

Review each substantial phase and the whole change before completion
or PR readiness. One review covers both for the same outcome, base and
head. Require follow-up on material changes, including fixes. For rebases
and immaterial edits apply `review-guidelines`.
Incomplete coverage never clears the gate. Obtain the missing review or
report a blocker.

Provide the request, requirements, diff, base and head commits, validation results
and base review rules. Include earlier reports and subsequent commits.
The reviewer independently applies `review-guidelines`.

## Handling findings

Reproduce or trace each finding on the current code before changing anything.
Apply this to every reviewer, including bots.

- **Valid.** Fix the cause and check sibling sites. Add a regression test
  that fails before the fix or explain why it cannot be automated. Reply
  by ID with commit and evidence.
- **Unfounded.** Reply by ID with the guard, test or documented trade-off.
  Never change code solely to satisfy a reviewer.
- **Disputed.** Challenge severity with evidence. Never downgrade silently.
  You may decline P2 or P3 when cost outweighs risk, giving the reason.
  Only the operator can accept or defer a P0 or P1.

Use `review-guidelines` for blocking status and round counting. After three
review rounds with blocking findings still open, stop. Give the operator
the open findings, changes per round and your recommendation.

OpenCode's free-tier models on its own provider currently refuse an agent whose
shell is denied, as this repository's OpenCode reviewer's is, with "can only be
used from within OpenCode" (OpenCode issue 49723, open on 2026-10-22). Run that
reviewer with another model or use another reviewer; don't loosen its
permissions.

## Optional cross-family review recipe

Use `worktrees-and-scratch`. Save the handoff and prompt there, telling
the reviewer to follow the saved rules instead of the worktree's. Use the
base commit's copy. Only confirmed absence permits the head copy.
Stop on read errors. Set `base` and `head` to the reviewed commits and
`scratch` to the scratch directory.

```sh
(
  set -e
  rules=.agents/skills/review-guidelines/SKILL.md
  git diff "$base...$head" > "$scratch/review.diff"
  entry=$(git ls-tree --full-tree "$base" -- "$rules")
  revision=$base
  if [ -z "$entry" ]; then revision=$head; fi
  git show "$revision:$rules" > "$scratch/review-guidelines.md"
  test -s "$scratch/review-guidelines.md"
)
```

Only after success, run the reviewer read-only inside a worktree.
Assess the report as above and remove the scratch files.
