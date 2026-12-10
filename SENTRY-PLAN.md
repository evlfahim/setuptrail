# SetupTrail

> A local-first, executable setup runbook that captures every command it took to get a repo building, replays them in order, and re-verifies on a schedule — telling you the exact step and command that drifted instead of "it doesn't build, ask Dave".

Task: SetupTrail: local-first setup runbook that records every command you ran to get a repo building (install, env, seeds, ports, plus the one that broke), orders it into a replayable script and re-verifies it on a schedule, flagging the exact step that drifted; better than READMEs/onboarding docs by being executable and self-testing, later a VS Code plugin #devtools #vscode #web _(idea from Jarvis)_

## Why it is better than what exists
- README.md / onboarding wiki pages
- make / just task scripts
- devcontainer + docker-compose smoke tests
- CI-only build checks (fail after the push, not before)
- hand-written setup checklists
- 'ask a teammate how they got it running'

## Features
- trail.yaml runbook format: ordered steps, each with commands[], verify[], required binaries, ports, timeout, tags
- capture mode: a shell wrapper records every command with cwd, exit code, duration, and stdout/stderr tail into an append-only JSONL trail log
- replay engine: runs steps in order, stops at first failure, supports --from <step>, --only <tag>, --dry-run, and per-step timeouts
- per-step verification hooks so a step is only green if its own check command passes — no silently broken steps
- environment fingerprint: node/package-manager versions, lockfile hash, git SHA, OS/arch, required binaries, ports in use — snapshotted to .setuptrail/env.json
- drift detection: diffs the current fingerprint against the recorded baseline and names the exact step + field that changed (version bump, lockfile change, port taken, missing binary)
- failure classifier with fix hints: EADDRINUSE → suggest port/kill, ENOENT binary → suggest install command, version mismatch → suggest nvm/volta pin
- incremental replay: skip steps whose command hash + inputs are unchanged; --force to re-run everything
- scheduled re-verification: `trail verify --schedule` emits a cron/launchd entry, and `trail watch` re-runs on lockfile/config changes
- dual output: human markdown report plus machine-readable JSON (exit code 0/1) so it works as a pre-push hook or CI gate
- self-hosting: SetupTrail ships its own trail.yaml and a test that replays it on a clean clone
- zero network, zero paid services, zero daemon required — everything is files in the repo

## Stack
TypeScript on Node 20 with npm workspaces (packages/core, packages/cli, packages/vscode); vitest for tests, zod for the runbook schema, commander for the CLI, yaml for parsing, node:fs + JSONL for the local store; cron/launchd for scheduling; esbuild for bundling the extension.

## Becoming a plugin
Core logic lives in packages/core as a pure library with zero `vscode` imports: it exposes `loadRunbook()`, `replay()`, `fingerprint()`, `diffDrift()` and an event emitter (onStepStart / onStepOutput / onStepResult / onDrift). packages/cli is a thin commander wrapper over that API. packages/vscode is the only place that imports `vscode`: it subscribes to the core events, renders a TreeView of steps with pass/fail/drift icons, adds 'Run step' and 'Replay from here' commands, and pipes step output into a VS Code Terminal via a shell-integration shim. Packaging is `npm run package:vscode` (esbuild bundles core into the extension, activationEvents on workspaceDetect of trail.yaml), so the same core could later be wrapped as a JetBrains plugin, a web dashboard, or a GitHub Action without touching business logic.

## Steps
- [x] 1. Scaffold the npm-workspaces monorepo (packages/core, packages/cli, packages/vscode) with TypeScript, vitest, eslint and a smoke test; verify with `npm test`.
- [x] 2. Define the trail.yaml runbook schema in packages/core with zod (steps, commands, verify, requires, ports, timeout, tags) and write round-trip tests for valid and malformed fixtures; verify with `npm test -- schema`.
- [x] 3. Implement the runbook loader/parser that resolves a repo path to an ordered step list and rejects duplicate step ids; verify with `npm test -- loader`.
- [x] 4. Implement capture mode: a `trail-record` shell wrapper that appends each command's cwd, exit code, duration and output tail to .setuptrail/trail.jsonl; verify by recording a fixture script and asserting the JSONL contents.
- [x] 5. Implement the environment fingerprinter (node/pm versions, lockfile hash, git SHA, OS/arch, required binaries, listening ports) writing .setuptrail/env.json; verify with `npm test -- fingerprint` against a stubbed host.
- [x] 6. Implement the replay engine in packages/core: ordered execution, fail-fast, per-step timeout, --from/--only/--dry-run; verify with `npm test -- replay` using a fixture repo that fails on step 3.
- [x] 7. Implement per-step verification hooks so each step runs its own verify command and only reports green on exit 0; verify with `npm test -- verify` covering a step whose command succeeds but whose verify fails.
- [x] 8. Implement drift detection: diff current fingerprint vs recorded baseline and emit the exact step id plus the changed field; verify with `npm test -- drift` on two committed env snapshots.
- [x] 9. Implement the failure classifier and fix-hint library (port in use, missing binary, version mismatch, lockfile change, network offline); verify with `npm test -- classify` over recorded failure logs.
- [x] 10. Implement the report renderer producing both markdown and JSON with the failing step, command, exit code, log tail and hint; verify with `npm test -- report` and a snapshot of the markdown output.
- [x] 11. Implement incremental replay caching keyed on command hash plus input files, with --force to bypass; verify with `npm test -- cache` asserting unchanged steps are skipped.
- [x] 12. Implement scheduling: `trail verify --schedule` emits a cron/launchd entry and `trail watch` re-runs verification on lockfile/config change; verify with `npm test -- schedule` on generated cron text.
- [x] 13. Exclude e2e.test.ts from nested vitest runs: add `exclude: ['**/e2e.test.ts']` to vitest.config.ts (or have the e2e test write a clone-specific vitest.config.ts that excludes itself), then verify with `npm test -- e2e` that the nested `npm test` inside the clone no longer recurses and all e2e tests pass.
- [x] 14. Run the full test suite (`npm test`) and lint/typecheck/build (`npm run lint && npm run typecheck && npm run build`) to confirm the e2e exclusion doesn't break any other tests and the entire project is green; fix any regressions if found.
- [x] 15. Verify the self-hosted trail.yaml is correct and complete: confirm it loads from the repo root, all 4 steps (install, build, test, lint) have valid verify hooks and requires, and the e2e test asserts artifacts and trail log contents match expectations; run `npm test -- e2e` one final time to confirm a clean pass.
- [x] 16. Build the VS Code extension shell in packages/vscode: TreeView of steps with status icons, 'Run step' / 'Replay from here' commands, and terminal output piping, importing only packages/core; verify with `npm run compile:vscode` and a core-event unit test.
- [x] 17. Write the README: how to record a trail, replay it, schedule verification, read the drift report, and how to wrap packages/core as a VS Code plugin or other UI; verify with `npm run docs:check` (no truncated sections, all commands present).
- [x] 18. Add `trail import`/`trail synthesize` that converts .setuptrail/trail.jsonl into an ordered trail.yaml (dedupe, group by --step, infer verify from exit code) and test it against a recorded fixture.
- [x] 19. Actually run `npm test && npm run lint && npm run typecheck && npm run build` and paste the real output into SENTRY-LOG.md, including the e2e clean-clone replay.
- [x] 20. Ship the esbuild packaging path for packages/vscode promised in the plan (or correct the README, which says tsc) and add a smoke test that the bundled extension activates on workspaceDetect of trail.yaml.
- [ ] 21. Add a GitHub Actions workflow that replays the self-hosted trail.yaml, gitignore the committed tsconfig.tsbuildinfo files, and finish the truncated README section on the core API.
