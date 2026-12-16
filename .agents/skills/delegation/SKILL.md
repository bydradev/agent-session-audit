---
name: delegation
description: >-
  Use when deciding whether to delegate, splitting substantial work into subtasks or parallel agents, or integrating delegated output. Covers when to fan out, what the primary agent keeps, treating delegated output as unverified, and isolating parallel file changes.
---
<!-- gh-repo-bootstrapper: template-owned; sha256=a90e7e76456f84a4c4fbf502d6e97db8ef4f32ea0f910d13de41b6c174dbe5e3 -->

# Orchestration and delegation

Delegate bounded subtasks when available and substantial work benefits
from independent execution, specialization, parallelism or context
management. Keep small or tightly coupled work together.

Give each agent its outcome, scope, constraints and checks. Isolate parallel
edits in separate workspaces or worktrees. Otherwise sequence them with one
owner per mutable area.

The primary agent owns architecture, decomposition, coordination, difficult
decisions, integration, review and final verification. Treat delegated output
as unverified until integrated, reviewed and validated against repository
requirements.
