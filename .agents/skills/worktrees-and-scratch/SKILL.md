---
name: worktrees-and-scratch
description: >-
  Use before creating a git worktree, verification copy, or temporary file, running checks in an isolated tree, or finishing a task that created any of these. Covers verifying in place, where worktrees live, reusing one worktree per purpose, shared build caches, scratch directories, and cleanup.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=8d0c4eb3dfa27f917b5c99f4b44213735bed96134502d8432eadab58cf418e26 -->

# Worktrees, verification copies, and scratch output

1. **Verify in place** when the working tree reflects the change. For
   clean-tree checks, mutations or comparisons that need isolation, use
   `git worktree add --detach`. Never copy a checkout with `cp -R`, `rsync`
   or similar. A worktree starts from tracked files without copied builds
   or dependencies.
2. **Keep worktrees outside the checkout**, together per repository. Use
   the harness location or e.g. `../.worktrees/<repo>/<purpose>`. Nested
   worktrees interfere with discovery, type checking and watchers.
3. **Reuse one worktree per purpose** across runs, revisions and reviewers.
   Switch commits there. Clean only a worktree you created for this task.
   Share build caches as `AGENTS.md` *Tooling* or `local-validation-<type>`
   directs. Otherwise keep dependencies and build output in that worktree.
4. **Use session scratch** or a fresh `mktemp -d` directory, never at fixed
   paths in `/tmp`, alongside the checkout or in sibling folders. Keep
   lasting evidence only where documented. Otherwise summarize it.
5. **Clean up before finishing.** Use `git worktree remove` for worktrees
   you added, then `git worktree prune`. Delete your scratch output.
   Remove only what this task created, including in shared worktrees.
   Preserve other work and report leftovers, locations and reasons.
