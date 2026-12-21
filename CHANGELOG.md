# Changelog

## [0.2.0](https://github.com/bydradev/agent-session-audit/compare/v0.1.0...v0.2.0) (2026-12-21)


### ⚠ BREAKING CHANGES

* without a terminal, a real session is sent only with --yes, and --search lists sessions without auditing one; programmatic runAudit callers without a prompter must pass yes: true.

### Features

* add HTML report ([#6](https://github.com/bydradev/agent-session-audit/issues/6)) ([aaa6578](https://github.com/bydradev/agent-session-audit/commit/aaa65781b2e8aa858e50efd5cec6d465522bdfd5))
* ask only about CLIs with a parser in the guided start ([#20](https://github.com/bydradev/agent-session-audit/issues/20)) ([656f34f](https://github.com/bydradev/agent-session-audit/commit/656f34f595ebdc2457acc85901674698fdb12cba))
* ask to open the report in the browser after every run ([ff58de6](https://github.com/bydradev/agent-session-audit/commit/ff58de6f12211439f63e20fc0ce8b4e6eba06d98))
* ask whether to compare with shorter reads for your own sessions ([f448b9c](https://github.com/bydradev/agent-session-audit/commit/f448b9c65530617d3e50237bf2952391f8a0e0ca))
* audit agent sessions with SubQ Savant ([#4](https://github.com/bydradev/agent-session-audit/issues/4)) ([918fa86](https://github.com/bydradev/agent-session-audit/commit/918fa86023f0845ecf0da5b8cc01d72e8922b544))
* check the API key before the first menu ([f448b9c](https://github.com/bydradev/agent-session-audit/commit/f448b9c65530617d3e50237bf2952391f8a0e0ca))
* give the request preview's token totals in plain words ([ff58de6](https://github.com/bydradev/agent-session-audit/commit/ff58de6f12211439f63e20fc0ce8b4e6eba06d98))
* guided start, progress and a readable terminal summary ([#13](https://github.com/bydradev/agent-session-audit/issues/13)) ([44d0ed7](https://github.com/bydradev/agent-session-audit/commit/44d0ed7e87d14901b879802718009ff76b057f96))
* local session search, listing and prompts ([#7](https://github.com/bydradev/agent-session-audit/issues/7)) ([40763be](https://github.com/bydradev/agent-session-audit/commit/40763be33a36a0d4aa0e0aaeeedf1a12521d850c))
* offer the lead session alone when an own session is over the limit ([f448b9c](https://github.com/bydradev/agent-session-audit/commit/f448b9c65530617d3e50237bf2952391f8a0e0ca))
* order report findings by severity and filter by severity ([f448b9c](https://github.com/bydradev/agent-session-audit/commit/f448b9c65530617d3e50237bf2952391f8a0e0ca))
* parse Claude Code transcripts ([#10](https://github.com/bydradev/agent-session-audit/issues/10)) ([5b624f7](https://github.com/bydradev/agent-session-audit/commit/5b624f769dc9f537a86c766c59201d12d6ab8de2))
* parse Codex transcripts ([#8](https://github.com/bydradev/agent-session-audit/issues/8)) ([27c659e](https://github.com/bydradev/agent-session-audit/commit/27c659edf418d4b655968ef1b7a8ee0b52935ae8))
* plainer session list, per-read figures and a severity filter ([#16](https://github.com/bydradev/agent-session-audit/issues/16)) ([f448b9c](https://github.com/bydradev/agent-session-audit/commit/f448b9c65530617d3e50237bf2952391f8a0e0ca))
* redesigned HTML report with full byte and token accounting ([#12](https://github.com/bydradev/agent-session-audit/issues/12)) ([f1b7208](https://github.com/bydradev/agent-session-audit/commit/f1b72086ed3a9d4bd911dc5f170d1b6aab78b623))
* repair ambiguous quotes and finalize the README ([#11](https://github.com/bydradev/agent-session-audit/issues/11)) ([8ddcf5f](https://github.com/bydradev/agent-session-audit/commit/8ddcf5fee924b297caab41528364dc60a6d324d3))
* show the reasoning effort in the preview, summary and reports ([656f34f](https://github.com/bydradev/agent-session-audit/commit/656f34f595ebdc2457acc85901674698fdb12cba))
* show what each shorter read really sends ([#21](https://github.com/bydradev/agent-session-audit/issues/21)) ([7800a98](https://github.com/bydradev/agent-session-audit/commit/7800a9894236df42de6c97eaa6464c05e23cc9f7))


### Bug Fixes

* accept a quote found in the cited command's own output ([88060a7](https://github.com/bydradev/agent-session-audit/commit/88060a707fcb5d35aa3f91c45344ac90f708cab5))
* ask again when Savant answers a real session without reviewing it ([#15](https://github.com/bydradev/agent-session-audit/issues/15)) ([88060a7](https://github.com/bydradev/agent-session-audit/commit/88060a707fcb5d35aa3f91c45344ac90f708cab5))
* bump package.json on release and record it in audit.json ([216ff16](https://github.com/bydradev/agent-session-audit/commit/216ff16a9e6c94be4ec9e94e1204a72adec27c8f))
* correct overstated claims in the help, docs and Node requirement ([#22](https://github.com/bydradev/agent-session-audit/issues/22)) ([5b35902](https://github.com/bydradev/agent-session-audit/commit/5b35902890894974cd0911d05a78b1c206dada8e))
* describe a comparison cut as a read cut short in the reports ([a17b6d3](https://github.com/bydradev/agent-session-audit/commit/a17b6d3d45664f6ae746c0db5f991ce48fcca3a5))
* find subagent files when a session starts with new record types ([88060a7](https://github.com/bydradev/agent-session-audit/commit/88060a707fcb5d35aa3f91c45344ac90f708cab5))
* keep the recall fixture from hinting at its answers ([#14](https://github.com/bydradev/agent-session-audit/issues/14)) ([ff58de6](https://github.com/bydradev/agent-session-audit/commit/ff58de6f12211439f63e20fc0ce8b4e6eba06d98))
* read the rule files at the session's head commit ([88060a7](https://github.com/bydradev/agent-session-audit/commit/88060a707fcb5d35aa3f91c45344ac90f708cab5))
* redact more secret formats before sending and in reports ([a17b6d3](https://github.com/bydradev/agent-session-audit/commit/a17b6d3d45664f6ae746c0db5f991ce48fcca3a5))
* require --yes without a terminal and redact more secret formats ([a17b6d3](https://github.com/bydradev/agent-session-audit/commit/a17b6d3d45664f6ae746c0db5f991ce48fcca3a5))
