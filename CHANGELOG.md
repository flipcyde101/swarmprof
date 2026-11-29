# Changelog

All notable changes to swarmprof are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- `npm test` now builds first (`pretest`), so the end-to-end tests pass on a fresh clone.

### Changed
- README leads with the problem and a 30-second quick start with recorded output, and adds install options.

### Added
- Demo video and poster under `docs/media`.
- This changelog and a launch post draft (`docs/launch-draft.md`).

## [0.1.0] - 2026-11-21

First public release.

### Added
- Parsers for OpenTelemetry `gen_ai.*` OTLP/JSON, Claude Code JSONL transcripts, Codex / OpenCode JSONL logs, Chrome Trace JSON and generic JSONL, with format auto-detection.
- Concurrency analysis: average and peak concurrency, parallel efficiency and per-agent utilization.
- Autopsy findings: `CRITICAL_PATH`, `DUPLICATE_READ`, `RETRY_LOOP` and `IDLE_WAIT`, with wasted-token estimates.
- `swarmprof analyze`, with a standalone interactive HTML flamegraph (`--out`), Perfetto / Chrome Trace export (`--chrome-trace`) and JSON output (`--json`).
- `swarmprof receive`: a loopback-only OTLP/HTTP JSON receiver with optional `node:sqlite` persistence and live `/v1/report` and `/health` endpoints.
- `swarmprof --demo`: a built-in four-agent fixture trace.
- Programmatic API.

[Unreleased]: https://github.com/flipcyde101/swarmprof/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/flipcyde101/swarmprof/releases/tag/v0.1.0
