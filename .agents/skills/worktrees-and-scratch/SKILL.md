---
name: worktrees-and-scratch
description: Create, use and clean up worktrees, verification copies and scratch output.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=cef16e2755105b0436f7eee5294f2f6e0bd96c8371b47595514fb16fda0a0175 -->

# Worktrees, verification copies, and scratch output

1. **Verify in place** when the working tree reflects the change. Use
   `git worktree add --detach` for clean-tree checks, mutations or comparisons
   that need isolation. Never copy a checkout with `cp -R`, `rsync` or similar.
2. **Keep worktrees outside the checkout**, grouped per repository. Use the
   harness location or e.g. `../.worktrees/<repo>/<purpose>`. Nesting interferes
   with discovery, type checks and watchers.
3. **Reuse one worktree per purpose** across runs, revisions and reviewers.
   Switch commits there. Share build caches as `AGENTS.md` *Tooling* or
   `local-validation-<type>` directs. Otherwise keep dependencies and build
   output in the worktree.
4. **Use session scratch** or a fresh `mktemp -d` directory, never at fixed
   paths in `/tmp`, alongside the checkout or in sibling folders. Keep lasting
   evidence only where documented. Otherwise summarize it.
5. **Clean up before finishing.** Run `git worktree remove` for worktrees you
   added, then `git worktree prune`. Delete your scratch output. Remove only
   what this task created, including in shared worktrees. Preserve other work
   and report leftovers, locations and reasons.
