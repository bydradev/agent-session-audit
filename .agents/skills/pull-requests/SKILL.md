---
name: pull-requests
description: Use before committing or preparing, opening, editing, readying, unblocking or merging a PR.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=e8cb7ae51239a2b680b4609d80b16ef87e7cbbacc4ed7f911a6ed3c61bacb7b1 -->

# Commits and pull requests

Commit coherent steps as `type(scope): subject` under
[Conventional Commits](https://www.conventionalcommits.org). Scope is optional.
Use a lowercase imperative without a final period.

## When to open

- Before opening any PR, including a draft, pass local checks and tests. Follow
  `fresh-eyes-review` for clean independent local review and, if gh-agent-kit
  is installed on the trusted base, clean local kit review and scan. Recheck
  fixes. Run pre-push checks even for backup or handover.
- Follow *Dependency updates* in `review-guidelines` to record any pending
  dependency-age merge gates during local review.
- Verify posted Markdown. Before marking a draft ready, recheck these gates and
  the Markdown. For bot drafts, verify the current head with `fresh-eyes-review`.
  Only verified routine Release Please PRs with exclusively generated release
  metadata skip independent review. All other gates still apply.
- Run hosted checks and reviews that need a ready PR. Apply *Definition of done*
  to the current head. Use `docs/branch-protection-runbook.md` for blocked checks.

## Standard PRs

Use one Conventional Commit title for the main change. It sets the squash
subject, changelog and version signal. Split distinct changes or list extras in
the body. Put exactly one line at column zero, based on the full diff.

| Body line | Meaning | Title type |
| --- | --- | --- |
| `User-visible: yes` | Changes what ships, runs or is output, including help | `feat`, `fix`, `perf`, `revert` or a breaking change |
| `User-visible: no` | Docs available on merge, CI, tests, internal tooling or refactoring | `docs`, `ci`, `test`, `chore`, `build` or `refactor` |

Mark breaking changes with `!` or a descriptive `BREAKING CHANGE:` footer. Use a
full SemVer value for `Release-As:` (e.g. `1.2.3` or `1.2.3-rc.1`). Keep
`BEGIN_COMMIT_OVERRIDE` out of prose. Follow title-check diagnostics. Body edits
rerun the check. Release Please and Dependabot are exempt.

Follow the PR template. After prose, put extra entries at column zero with bare
types, short imperatives and blank lines between entries. Omit bullets and
repeats. Put details underneath. The default preset renders only `feat`
(or `feature`), `fix`, `perf` and `revert` and defines no `deps` type.

Pass multiline bodies with `gh ... --body-file` and read them back with
`gh pr view <n> --json body --jq .body`.

## Attribution

Verify both the actual provider and model for each material AI contribution.
If either remains unverified, ask the operator before committing or publishing
the contribution.

- **Commit.** For material AI contributions, preserve an accurate harness
  trailer naming the actual provider and model or use
  `Co-Authored-By: <Tool> (<provider> <model>) <address>`.
- **Standard PR body.** Replace the harness footer with a `---` rule and one
  `*Prepared with the assistance of <Tool> (<provider> <model>).*`
  line. Keep commit trailers in commits.
- **Standard squash.** Preserve the commits' trailers and addresses. Add a
  trailer only for material contributions to the change.

Use the tool's attribution address for its trailer. If you add your own sign-off,
use only your personal noreply address (`ID+login@users.noreply.github.com`).
Never take the address from the merge account. Resolve privacy conflicts before
publishing.

Tool addresses are Codex `noreply@openai.com`, Antigravity CLI
`224641728+gemini-cli-robot@users.noreply.github.com`, OpenCode
`noreply@opencode.ai`, OMP `noreply@omp.sh` and OMO `noreply@omo.dev`.

## Squash merges

Apply *GitHub operations* and, for bot PRs, `fresh-eyes-review`. Check required
checks, reviews, conversations and operator conditions on the current head.
Verify every third-party version added or moved on the current PR head has
met the full seven-day wait or qualifies for the recorded security exception
under *Dependency updates* in `review-guidelines`. Stop if eligibility is unverified.
Reverify if the head moves.

- **Standard.** Use the PR title as subject and a nonempty body with PR prose,
  extra entries at column zero separated by blank lines, release footers and
  one trailer per line. Preserve extra entries, breaking notes and
  `Release-As:` exactly. Release Please reads the squash commit unless the PR
  body contains a `BEGIN_COMMIT_OVERRIDE` block. Keep that block intact in the
  PR. Use a one-line message only without extra entries, release or breaking
  notes, or trailers. For `gh pr merge <n> --squash`, pass `--subject` and
  `--body-file`. For `merge_pull_request`, set `merge_method: squash` and
  `commit_message` explicitly.
- **Release Please.** Leave the generated PR title and body alone. Use GitHub's
  default squash title and body with no custom message or added co-author
  trailer.

Verify the remote message at the squash SHA. Fetch, then run
`git show -s --format=%B <sha>`. Report discrepancies immediately.

## Sources

- Release Please v17.6.0 and v17.11.2 with
  conventional-changelog-conventionalcommits 6.1.0 for entries, squash and
  overrides (2026-10-18 and 2026-10-23), and v17.6.0 with node-html-parser
  6.1.11 and 6.1.13 for body readback (2026-10-22).
- 24 squash commits on gh-repo-bootstrapper's `main` for GitHub's default
  message separator and trailers (checked 2026-10-23).
- The `github/github-mcp-server` README for `merge_pull_request` parameters
  (checked 2026-10-16).
