# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0]

First release: a local-first, executable setup runbook that records every
command it took to get a repo building, replays them in order, and
re-verifies on a schedule — naming the exact step and command that drifted.
Zero network calls, zero paid services, zero daemons: everything is files in
the repo (`trail.yaml` + `.setuptrail/`).

### Added

- **Runbook format** — `trail.yaml` schema (zod-validated) with ordered steps,
  each carrying `commands[]`, `verify[]`, required binaries/ports, timeout,
  tags and cache inputs; loader rejects duplicate step ids with typed
  `RunbookLoadError` codes.
- **Capture mode** — the `trail-record` shell wrapper records every command
  (cwd, exit code, duration, timestamps, stdout/stderr tail) into an
  append-only JSONL trail log at `.setuptrail/trail.jsonl`.
- **Import / synthesize** — `trail import` (alias `trail synthesize`) turns a
  recorded JSONL log into an ordered, deduped, schema-valid `trail.yaml`,
  grouping by step/tag, inferring verify hooks from exit codes, and
  round-tripping through the schema.
- **Replay engine** — ordered execution, fail-fast, per-step timeouts, and
  `--from <step>` / `--only <tag>` / `--dry-run` selection; a step is only
  green if its own `verify` commands exit 0.
- **Incremental replay cache** — steps whose command hash + input-file hashes
  are unchanged are skipped (`.setuptrail/cache.json`); `--force` bypasses it.
- **Environment fingerprint** — node/package-manager versions, lockfile
  name + sha256, git SHA + dirty flag, OS/arch, required binary versions and
  listening TCP ports, snapshotted to `.setuptrail/env.json` with a
  `recordBaseline()` freeze to `.setuptrail/env.baseline.json`.
- **Drift detection** — diffs the current fingerprint against the baseline and
  names the exact step id plus the changed field (version bump, lockfile
  change, port taken, missing binary).
- **Failure classifier with fix hints** — port-in-use (`EADDRINUSE`),
  missing binary (`ENOENT`), version mismatch, lockfile change, network
  offline and timeout, each with a suggested fix.
- **Dual-format reports** — human markdown (verdict banner, failing step with
  command / exit code / log tail / fix hint, per-step table, drift section)
  plus stable versioned JSON, with exit code 0/1 for pre-push hooks and CI
  gates.
- **Scheduling** — `trail verify --schedule cron|launchd` emits a crontab line
  or launchd plist; `trail watch` re-runs verification on lockfile/config
  changes via a polling watcher, no daemon.
- **Self-hosting** — the repo ships its own `trail.yaml` (install → build →
  test → lint) and an e2e test replays it inside a clean clone.
- **VS Code extension shell** — TreeView of steps with pass/fail/drift icons,
  `setuptrail.runStep`, `setuptrail.replayFromHere`, `setuptrail.refresh`,
  `setuptrail.checkDrift` and `setuptrail.classifyLastFailure` commands, and
  terminal output piping; esbuild packaging path (`npm run package:vscode`)
  with a bundle smoke test that activates the extension against a stubbed
  `vscode` host.
- **CI** — GitHub Actions workflow (`.github/workflows/trail.yml`) that
  replays the self-hosted trail on every push and PR and uploads the JSON
  verify report as the `trail-verify-report` artifact.
- **Docs tooling** — `npm run docs:check` validates the README (required
  sections, commands, balanced fences, no truncation).

[0.1.0]: https://github.com/OWNER/setuptrail/releases/tag/v0.1.0