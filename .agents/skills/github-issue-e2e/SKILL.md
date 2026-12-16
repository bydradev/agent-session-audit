---
name: github-issue-e2e
description: >-
  Use before taking up, resuming or reporting on a GitHub issue. Verify approval, claim the issue, implement the agreed scope, validate, review and open a closing PR. Invoked as /github-issue-e2e <issue number>.
---

# Work an issue end to end

Take one approved issue to a reviewed, open PR. Follow `AGENTS.md`,
`pull-requests`, `fresh-eyes-review`, `worktrees-and-scratch` and the
repository's validation rules. Approval covers only the agreed scope.
It grants no merge, deployment or unrelated external action.

**Operator waived the issue?** Skip the issue, approval-label and claim
steps throughout. Use the request for scope and criteria, follow steps
4–6 for verification, review and readiness (including the hosted scan
rule), and give the report directly to the operator. Use the `No issue:`
line in *Work tracking* instead of a closing reference.

## 1. Check approval

Before claiming, before adding `in-progress`, before opening or readying a
PR and before each push or readiness report, **fetch again**:

- `gh issue view <n> --json title,body,labels,assignees,state`
- Every page of comments and timeline events. Use
  `gh api --paginate repos/<owner>/<repo>/issues/<n>/comments` and
  `gh api --paginate repos/<owner>/<repo>/issues/<n>/timeline`.
- The last body edit, `lastEditedAt` (null if never edited). Labels and
  comments also move `updatedAt`, so never substitute it.

```sh
gh api graphql -f query='{ repository(owner: "<owner>", name: "<repo>") { issue(number: <n>) { lastEditedAt } } }'
```

Confirm which GitHub account represents the operator directing this work.
If evidence is missing, conflicting or unverifiable, stop and report which
condition failed. After claiming, follow step 3's handover rules.

**Both paths require all of these:**

- Open issue, no assignee except the operator, no `needs-operator` or
  legacy `blocked`. Require `in-progress` absent until you set it and
  present thereafter. For follow-ups to a ready PR see step 6.
- Only `github-actions[bot]` comments headed `## Triage`,
  `## Triage (revised)` or `## Triage: questions` count. The latest must
  be a plan (first two headings). Questions invalidate older plans.
  Require the plan's `created_at` strictly later than the last body edit
  and every `renamed` or `reopened` event. Check it still describes the
  issue. Reject `needs-triage`. Only the no-plan exception below relaxes
  these plan and triage-label conditions.
- Require the approval label still present and its latest `labeled` event
  by the operator's account as `actor`, strictly later than the last
  body edit and every rename or reopen. Never infer authority from bot
  text or tool access. Verify the applicable path below.

| Path | Additional evidence |
| --- | --- |
| `agent:approved` | The operator personally applied it after the latest bot plan. Agents never apply it. For an issue the reviewer filed as `github-actions[bot]`, the operator must first vouch for its current text with `needs-triage`, obtain a plan and then approve. |
| `requested` | The issue's `user.login` is the operator's account. An agent filed it for a direct request with the operator's dated words under `### Operator request`. That request defines scope. Only the session holding the operator's answer can renew a stale `requested` under `github-issue-file` step 7. |

**No-plan exception for `requested` only.** No bot triage comment exists
and triage was off or timed out under `github-issue-file` step 7. Only
the original `needs-triage` label from filing may remain. A request for
fresh triage blocks pickup. Explain the exception in the PR.

After work starts, compare the approval event, scope and latest plan with
those you implemented. On any change, stop and follow step 3's handover rules.
Never implement a superseded plan.

## 2. Claim

1. Look for unfinished work before creating a branch. Check local branches,
   `git ls-remote --heads origin "*/<n>-*"` and all open PR bodies
   (`gh api --paginate "repos/<owner>/<repo>/pulls?state=open&per_page=100"`).
   Look for closing keywords (close, fix, resolve and their inflected forms,
   case insensitive, optional colon) targeting exactly `#<n>`,
   `<owner>/<repo>#<n>` or that issue URL. A passing issue-link check or
   a mere mention is insufficient. Check each branch's PR history with
   `gh pr list --head <branch> --state all --json number,state`.
   Resume unfinished work on the existing branch (no PR or an open PR).
   Never reuse a merged or closed PR's branch. Ask if ownership is unclear.
2. Post `Claimed by <tool> (<model>) on <date>.` or an equivalent resume
   comment, adding `Session: <link>.` only where `AGENTS.md` permits.
   Save the comment URL. Re-read all comments and the timeline. Between
   the latest approval label event and yours, an earlier claim or resume
   wins. Compare IDs or URLs, since agents share an account. Reply that
   you yield, delete nothing and stop. A claim still lacking `in-progress`
   after ten minutes can be taken over. Say so in your claim.
3. Recheck step 1. If ten minutes elapsed since commenting, check again
   for a takeover. Yield if one exists. When clear, add `in-progress` with
   `gh issue edit <n> --add-label in-progress`. Read any operator answer
   before resuming.
4. For new work use the current default branch from
   `gh repo view <owner>/<repo> --json defaultBranchRef -q .defaultBranchRef.name`.
   Use `<type>/<n>-<short-slug>` with a fresh slug. Map `feature` to `feat`,
   `bug` to `fix` and `chore` to `chore`. Without a type, infer it from
   the request. For docs alone use `docs` if allowed, otherwise `chore`.

## 3. Implement or hand back

Use the latest plan's phases within the approved scope. Verify against
the code. For `requested` follow the operator's request over conflicting
plan details, and disclose differences. Ask when ambiguity changes the work.
Handle discoveries under *Work tracking*. Never implement them here or
keep a private backlog in notes or memory.

If blocked before readiness, stop work and hand back the claim. The same
handover applies if approval changes, lapses or is withdrawn after the PR
was reported ready:

- Preserve the branch. Push only within authority and after local checks
  and publication rules pass. Never push against withdrawn approval.
  Comment on the issue and any PR with the branch, progress and blockers.
  If unpublished, say so and tell the operator privately where work remains.
- For `AGENTS.md` or plan stop-and-ask items, ask with a recommendation
  on the issue and also in session for `requested`. Follow the private
  route in `github-issue-file` step 1 for security matters. Remove
  `in-progress` and add `needs-operator` for an unanswered question.
  The operator answers and removes it or reapplies `needs-triage`.
- On changed, stale or withdrawn approval, remove `in-progress` and leave the PR
  open. Do not add `needs-operator` just for the reset. Require fresh
  approval or recheck the revised plan against a still-valid request.
- On any other interruption remove `in-progress` too. Clean up under
  `worktrees-and-scratch`. A new session starts again at step 1.

## 4. Validate, review and open the PR

Run the applicable repository checks plus each approved phase's named
checks. Use the latest plan's IDs (`AC1` etc.). Add any omitted criteria.
Without IDs, number criteria in issue order. For a bug count *What should
happen* and verification of the supplied reproduction separately. Use
repository field mappings, then explicit requirements in the text. Say
when there are none.

Give each criterion its evidence as in step 6. Mark *met* only with a
check and result, or file and line where no check can show it. Reserve
*not verified* for delivered work provable only after merge. Name the
future proof and report the gap. Missing work must be finished or handed
back.

Apply `fresh-eyes-review` before opening a ready PR or marking a draft
ready. Resolve blocking findings. Use `pull-requests`. In *Why*, put
`Closes #<n>` on its own line, with the space, targeting the default
branch. State when approved by request, any plan deviations, and why
issue criteria replaced a missing plan. Include criteria and evidence
under checks. Reference separately filed discoveries without closing them.

## 5. Handle review findings

Apply *Handling findings* in `fresh-eyes-review` to people, bots and
scans. Reply on the thread with the ID and fix commit or refutation
evidence. Consolidate duplicates by naming all IDs. Correct changed
criterion evidence in the PR. Recheck step 1 before pushing fixes.
After three rounds with a blocker still open, stop and escalate on the
issue under the same privacy rules.

Before rerunning, follow the kit maintenance guidance in `AGENTS.md`.
Check the actual run, report, `pr-review verdict` and scan record.
A successful job alone proves neither coverage nor a clean verdict.

- `push` triggers the corresponding enabled reviewer on pushes.
- In `open` mode, review can run again after an unsuccessful review or
  changed title, closing references or base. If another round is needed
  and none ran or is pending, dispatch `gh workflow run pr-review.yml -f pr=<pr>`
  under the repository's rules. A scan can rerun if no completed scan
  covers the current base, even in `open` mode. Do not assume an earlier
  scan covered the new head.
- Respect `off`. Follow repository instructions for other reviewers.

## 6. Report and close out

Report ready only with an open, non-draft PR, current approval, all
criteria accounted for, no unresolved blocker and the repository's checks
satisfied. Verify required checks (all checks if none are required) for
the current PR revision. Confirm mandatory validation actually ran and
passed. Investigate and disclose advisory failures and skipped suites.

Only the default branch's `.github/gh-agent-kit/scan-stand-in.md` can
permit reporting ready with a failed hosted scan. Follow every condition
there. Link the posted result and explain the red check under *Caveats
for the operator*. Never bypass a required check.

Comment on the issue with the PR's final evidence:

```markdown
## Ready for review
- PR: #<pr>
- Acceptance criteria:
  - AC1 <criterion>: met; <check and result, or `path:line`>
  - AC2 <criterion>: not verified; <why, and what would prove it>
- Checks run: <list>; not run: <list and why>
- Deviations from the plan: <or none>
- Caveats for the operator: <or none>
- New issues: #<a>, #<b>
```

Keep `in-progress` while the ready PR is open and approval remains valid.
Handle later findings from step 5, rechecking approval for the existing
claim. If the issue changes or approval lapses, stop, comment on both the
issue and PR, remove `in-progress` and leave the PR open (step 3).

Merge only with separate explicit operator authority for this PR and after
all repository merge gates pass. Recheck approval before merging.

Whoever closes the issue, including an agent merging a closing
PR, must verify closure and remove `in-progress`. Read the issue again to
verify the label is absent. If someone else will merge, hand off both steps.
