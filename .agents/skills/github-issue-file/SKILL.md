---
name: github-issue-file
description: >-
  Use before filing a GitHub issue for directly requested or discovered work. Covers private reporting, duplicate search, issue forms, request records and triage.
---

# File an issue

Follow *Work tracking* in `AGENTS.md` for when to file. Confirm authority
to publish, including any public-content checks. An explicit waiver covers
only the named work. For a waived issue, start a PR body line with
`No issue:` and give the reason. Do not file or claim one.

## 1. Keep security problems out of issues

Never describe a vulnerability, an exposed secret or anything an attacker
could use in an issue, comment or PR, even in a private repository. Stop.
Tell the operator only in a private session. Use the trusted base's
`SECURITY.md` to identify the private channel. If the policy is missing,
check other reporting guidance on that base. If the route is unclear,
unavailable or inconsistent, ask the operator privately without disclosing
details. Send a private report only at the operator's explicit request.

## 2. Search for a duplicate first

Search open and closed issues using words from the proposed title.
Read plausible matches.

```sh
gh api --paginate -X GET search/issues -f q='repo:<owner>/<repo> is:issue <terms>' \
  --jq '.items[] | "#\(.number) \(.state) \(.title)"'
```

- Open match covering the work? Reference it. Comment only to add missing
  evidence. Never create a duplicate or add `requested` to an existing
  issue. For implementation verify approval through `github-issue-e2e`.
  If it fails, ask the operator for the missing approval.
- Closed but still broken? Cite it and related issues in the new issue.

## 3. Choose the form

The CLI and API skip forms. Reproduce the headings and labels in
`.github/ISSUE_TEMPLATE/`. For `issue_forms: kit` in
`.github/gh-agent-kit.lock` (or an older lock missing this field), use:

| Form | For | Headings, in order | Labels |
| --- | --- | --- | --- |
| Bug | something behaves wrongly | What happens, What should happen, Steps to reproduce, References, Severity you expect | `needs-triage`, `bug` |
| Task | feature, chore or docs | Outcome, Acceptance criteria, References, Out of scope, Size | `needs-triage` |

For kit forms, list related issues under *References*. Put exclusions in
the Bug’s *What should happen* or the Task’s *Out of scope*.

For `own` or no lock, choose by `name` and `description` among the
repository's forms (exclude `config.yml`). Use each non-Markdown field's
`attributes.label` in order and the form's `labels`. Always include
`needs-triage`. For kit fields such as *Outcome* or *References*, use the
field mappings in `AGENTS.md`, then the closest existing field for any
unmapped detail. Never add kit headings to a custom form.

## 4. Write the body

Title it with the fault or desired result in repository terms. Use one
`### <heading>` per field followed by a blank line and its text. Fill
required fields, use `_No response_` for empty optional fields and copy
dropdown choices exactly.

- Give the exact input, command, file or page in *Outcome*, *What happens*
  or the local equivalent.
- Make each acceptance criterion a verifiable `- [ ]` line. For a bug,
  make the expected behaviour testable.
- Cite relevant files, lines, runs, PRs and issues including where the
  work surfaced. State exclusions and estimate size or severity.

**Direct request only.** Before creation verify the `requested` label
exists. If missing, tell the operator and stop. Append `### Operator request`
with the date and the operator's exact words. Omit prohibited details,
acknowledge omissions and confirm the scope remains clear. Include
`requested` among the labels only on a new issue for work the operator
asked you to implement. Never set `agent:approved`.

## 5. Create it

Use `worktrees-and-scratch` for the body file. Check the title and body
before posting. Supply every label from steps 3 and 4 exactly once.

```sh
gh issue create --repo <owner>/<repo> --title "<title>" --body-file <file> \
  --label needs-triage [--label <each other label>]
```

On API error, first confirm creation failed. For REST-only access use:

```sh
gh api repos/<owner>/<repo>/issues -f title="<title>" -F body=@<file> \
  -f 'labels[]=needs-triage' [-f 'labels[]=<each other label>']
```

Verify the posted body and labels. Remove the scratch file.

## 6. After filing

For a direct implementation request continue to step 7. Otherwise report
the issue number and link in the current PR or to the operator. Leave
remaining labels to triage. Do not implement or close the new issue.

## 7. Wait for triage on a direct request

Check all comment pages every minute or two. Count only comments by
`github-actions[bot]` headed `## Triage`, `## Triage (revised)` or
`## Triage: questions` after creation or your latest edit. Stop waiting
when one arrives, triage is off, or `KIT_TRIAGE_TIMEOUT_MINUTES` (default
15, range 1–360) plus 5 minutes have elapsed since that creation or edit.

Read the effective settings from the run, or check the nonempty repository
variable first (`gh api repos/<owner>/<repo>/actions/variables/<name> --jq .value`),
then `.github/gh-agent-kit.yml` on the default branch, then defaults.
A missing variable (404 with confirmed read access) falls through.
`KIT_ISSUE_TRIAGE` is off when unset or `off`, or the workflow
`.github/workflows/issue-triage.yml` is absent. Invalid settings are a
blocker. If settings are unreadable, wait for the comment or the deadline
(use the maximum for an unknown timeout).

- **Changed scope.** If someone else edited, retitled or reopened the
  issue, show the operator the change. Get confirmation before renewing
  `requested`. For a missed triage after an edit, only the operator or an
  agent they direct may reapply `needs-triage`.
- **Questions or `needs-operator`.** Stop. Ask the operator in your
  session with your recommendation. Record the dated answer under
  `### Operator request`, following step 4's privacy rules. Renew
  `requested` and wait again for triage after the edit.
- **Plan.** Continue through `github-issue-e2e`. Follow the request
  wherever the plan differs. Explain deviations in the PR. Ask the
  operator when ambiguity changes the work.
- **No bot triage comment ever and triage off or timed out.** Continue
  through `github-issue-e2e` on the filed request. Explain the missing
  plan in the PR. A stale plan or unanswered question cannot use this path.

Only the session holding the operator's answer may renew `requested`.
Remove it, add it again, and verify the new event is strictly later than
the edit, rename and reopen. On a timestamp tie wait a second and repeat
both actions.
