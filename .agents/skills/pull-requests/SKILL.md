---
name: pull-requests
description: Use before committing or preparing, opening, editing, readying, unblocking or merging a PR. Covers attribution and Release Please.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=0c259358c1a4d6f3a175077781ede4134ee6b73dc7f27838ad8a1247960681e4 -->

# Commits and pull requests

Commit small, coherent steps as you go. Use a [Conventional Commit](https://www.conventionalcommits.org)
subject, `type(scope): subject`. Scope is optional. Use a lowercase imperative
with no trailing period. Use the types below.

## When to open

- **Standard PR or draft to ready.** Complete the change, pass affected local
  checks and finish independent review where required by `AGENTS.md`. Resolve
  blockers before either route. Verify the posted Markdown, including
  paragraph breaks, on opening and again before leaving draft.
- **Earlier.** Push for backup or handover only after the repository's
  pre-push checks. Give a reason in the body for any early draft, such as
  CI-only validation, requested feedback or unfinished work handed back.
- **After opening.** Run checks and reviews that need a ready PR. Apply
  *Definition of done* to the current revision. Use
  `docs/branch-protection-runbook.md` for blocked required checks.

## Standard PRs

Write one concrete Conventional Commit title. It becomes the squash subject,
changelog entry and version signal. Split distinct changes or title the PR
after the most significant one and list the others as extra entries.

Decide from the diff first, including extra entries and breaking changes.
Put exactly one of these lines at column zero in the body.

| Body line | Meaning | Title type |
| --- | --- | --- |
| `User-visible: yes` | Changes what the project ships, does or outputs, including help | `feat`, `fix`, `perf`, `revert` or a breaking change |
| `User-visible: no` | Docs available on merge, CI, tests, internal tooling or refactoring | `docs`, `ci`, `test`, `chore`, `build` or `refactor` |

Never change the answer to fit a title. A breaking change uses `!` or a
descriptive `BREAKING CHANGE:` footer. Give `Release-As:` a numeric version.
Keep `BEGIN_COMMIT_OVERRIDE` out of prose. Follow title-check diagnostics.
Body edits rerun the check. Release Please and Dependabot PRs are exempt
from that check.

Follow the PR template. After prose, separate extra entries with blank lines.
Start each at column zero with a bare type and a short imperative, e.g.
`fix: retain the original pin`. No bullets or repeat of the title. Put detail
on a line underneath to avoid truncation. With the default preset only
`feat` (alias `feature`), `fix`, `perf` and `revert` render. Hidden types
include `docs`, `style`, `chore`, `refactor`, `test`, `build` and `ci`.
The preset defines no `deps` type.

For `gh pr create` or `gh pr edit` use `--body-file` for multiline Markdown.
Read it back with `gh pr view <n> --json body --jq .body`.

## Attribution

| Where | Required text |
| --- | --- |
| Commit materially written or changed by AI | Keep the harness's accurate model trailer or add `Co-Authored-By: <Tool> (<model>) <address>` with the actual model. |
| Standard PR body | Replace any harness footer. End with a `---` rule and one `*Prepared with the assistance of <Tool> (<model>).*` line. No commit trailers. |
| Standard squash | Carry the squashed commits' trailers into the merge message with their addresses unchanged. Merging a change you did not write, such as a Dependabot PR, adds no trailer. |

Never take the address for a trailer or sign-off from the account the merge
runs under. For your own sign-off use a noreply address such as
`ID+login@users.noreply.github.com`. Apply repository privacy rules before
publishing. Resolve any conflict before merging.

Tool addresses are Codex `noreply@openai.com`, Antigravity CLI
`224641728+gemini-cli-robot@users.noreply.github.com`, OpenCode
`noreply@opencode.ai`, OMP `noreply@omp.sh` and OMO `noreply@omo.dev`.

## Squash merges

First apply *GitHub operations* in `AGENTS.md`. For bot PRs, apply
`fresh-eyes-review` before merging. Check the current head, required checks,
reviews, conversations and any operator conditions. Stop if the head
changed until you verify the new revision.

- **Standard.** Supply the PR title as subject and a nonempty message.
  Include PR prose, extra entries at column zero separated by blank lines,
  any release footers and applicable trailers, one per line. Preserve extra
  entries, breaking notes and `Release-As:` exactly. Release Please reads
  the squash commit unless the PR body has a `BEGIN_COMMIT_OVERRIDE` block.
  In that case keep the block intact in the PR body. A one-line message
  requires no extras, release or breaking notes, or trailers.
  With `gh pr merge <n> --squash` pass `--subject` and `--body-file`.
  With `merge_pull_request` pass `merge_method: squash` and
  `commit_message` explicitly. Never assume the body carries over.
- **Release Please.** Leave the generated PR title and body alone. Use
  GitHub's default squash title and body with no custom message or added
  co-author trailer.

Verify the resulting message at the merged PR's squash SHA on the remote.
If using `git show -s --format=%B <sha>`, fetch that commit first. Report any
discrepancy immediately.

## Sources

- Which entries render and release, and how a squash body and override block
  are read: release-please v17.6.0 and v17.11.2 with
  conventional-changelog-conventionalcommits 6.1.0, checked 2026-10-18 and
  2026-10-23.
- How a release PR body is read back: release-please v17.6.0 with
  node-html-parser 6.1.11 and 6.1.13, checked 2026-10-22.
- GitHub's default squash message (dashes, then trailers): 24 squash commits
  on gh-repo-bootstrapper's `main`, checked 2026-10-23.
- `merge_pull_request` parameters: the `github/github-mcp-server` README,
  checked 2026-10-16.
