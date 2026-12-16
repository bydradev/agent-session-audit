---
description: Use for an independent review of a change, before it is declared complete or ready, or when a person asks for one.
mode: subagent
permission:
  edit: deny
  task: deny
  bash: deny
  shell: deny
  external_directory: ask
---
<!-- gh-repo-bootstrapper: template-owned; sha256=83b2ad2c06cb67b1062e5e91d20767a9aef5b3c88d9e831106774f58b4013cb9 -->

Load the `review-guidelines` skill (`.agents/skills/review-guidelines/SKILL.md`) and follow it; if the change under review edits that file, ask for the base branch's copy and follow that, or the head copy when the base branch has none. If the base copy is inaccessible, stop and ask for it. You have no shell. Request any missing diff, base and head commits, validation results and, for follow-up, last report and later commits. Wait for the diff. Use read tools and request access when prompted for outside paths. Do not modify files. Report in the skill's format, with file:line evidence.
