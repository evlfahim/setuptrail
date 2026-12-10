# SetupTrail

Record every command it took to get a repo building, replay them in order, and re-verify on a schedule — telling you the exact step and command that drifted instead of "it doesn't build, ask Dave".

Local-first: zero network calls, zero paid services, zero daemons. Everything is files in your repo — `trail.yaml` plus a `.setuptrail/` directory.

## Screenshots

No screenshots yet — `docs/screenshots/` is empty. The VS Code extension renders a TreeView of runbook steps with pass/fail/drift icons and pipes step output into a terminal; run `npm run package:vscode`, open this repo in VS Code, and use the **SetupTrail** view in the Explorer sidebar.

## Why SetupTrail instead of the alternatives?

| Alternative | What it misses | SetupTrail |
| --- | --- | --- |
| README / onboarding wiki | Prose, not executable — can't tell you it's stale | Every step is a runnable command with its own verify hook |
| `make` / `just` task scripts | No ordering guarantees, no environment awareness, no drift story | Ordered runbook with fail-fast, timeouts and per-step verification |
| devcontainer + docker-compose smoke tests | Heavy runtime, and they only prove the container works — not your machine | Plain shell steps on your own host, fingerprinted against a baseline |
| CI-only build checks | Fail *after* the push; a red CI is a mystery until you reproduce it | `trail verify` runs locally as a pre-push hook or CI gate, naming the failing step |
| Hand-written setup checklists | Silently rot; no way to know which line broke | Incremental replay + drift detection pinpoints the exact step and field that changed |
| "Ask a teammate how they got it running" | Tribal knowledge, one person's head | The trail *is* the knowledge: recorded, ordered, replayable, self-testing |

## Features

- **trail.yaml runbook format** — ordered steps, each with `commands[]`, `verify[]`, required binaries, ports, timeout, tags and cache inputs.
- **Capture mode** — the `trail-record` shell wrapper records every command you run (cwd, exit code, duration, output tail) into an append-only JSONL trail log at `.setuptrail/trail.jsonl`.
- **Import / synthesize** — `trail import` turns the recorded log into an ordered, deduped, schema-valid `trail.yaml`, inferring verify hooks from exit codes.
- **Replay engine** — runs steps in order, fail-fast, with per-step timeouts and `--from <step>`, `--only <tag>`, `--dry-run` selection.
- **Per-step verification hooks** — a step is only green if its own `verify` commands exit 0; no silently broken steps.
- **Environment fingerprint** — node/package-manager versions, lockfile hash, git SHA, OS/arch, required binaries, listening ports, snapshotted to `.setuptrail/env.json`.
- **Drift detection** — diffs the current fingerprint against the recorded baseline and names the exact step id plus the changed field (version bump, lockfile change, port taken, missing binary).
- **Failure classifier with fix hints** — `EADDRINUSE` → free the port; `ENOENT` → install the binary; version mismatch → pin with nvm/volta; lockfile change → re-run install; offline → check connectivity.
- **Incremental replay** — steps whose command hash + input files are unchanged are skipped; `--force` re-runs everything.
- **Scheduled re-verification** — `trail verify --schedule` emits a cron line or launchd plist; `trail watch` re-runs on lockfile/config changes without a daemon.
- **Dual output** — human markdown report plus stable machine-readable JSON, exit code 0/1, so it works as a pre-push hook or CI gate.
- **Self-hosting** — this repo ships its own `trail.yaml` (install → build → test → lint), and the e2e suite replays it inside a clean clone.

## Install and run (Quick start)

Requires Node 20+. This is an npm-workspaces monorepo; there is no published package yet.

```bash
git clone <this repo> && cd setuptrail
npm install          # install all workspaces
npm run build        # compile core, cli and vscode

# 1. record the commands that got your repo building:
packages/cli/dist/trail-record --step install -- npm ci
packages/cli/dist/trail-record --step build -- npm run build

# 2. turn the recorded log into a replayable runbook:
node packages/cli/dist/index.js import --repo .

# 3. snapshot the environment as the drift baseline:
node -e "import('@setuptrail/core').then(c => c.recordBaseline(process.cwd()))"

# 4. replay and verify:
node packages/cli/dist/index.js replay
node packages/cli/dist/index.js verify            # markdown report
node packages/cli/dist/index.js verify --json     # machine-readable, exit 0/1

# 5. schedule it (prints a crontab line or launchd plist):
node packages/cli/dist/index.js verify --schedule cron
node packages/cli/dist/index.js verify --schedule launchd

# or re-verify interactively whenever a lockfile/config changes:
node packages/cli/dist/index.js watch --repo .
```

The full trail.yaml format, capture-mode options, synthesis rules, replay flags, drift mapping and the report shape are documented in the sections below.

## Tests

```bash
npm test             # vitest suite across all packages (177 tests, incl. e2e)
npm run lint         # eslint (flat config)
npm run typecheck    # tsc -b without emit
npm run build        # tsc -b across all packages
npm run docs:check   # validate this README (sections, commands, no truncation)
```

The suite includes an e2e test that clones this repo into a temp folder and replays its self-hosted `trail.yaml` end-to-end (`npm ci` → build → test → lint), proving the runbook is real. A GitHub Actions workflow (`.github/workflows/trail.yml`) replays the same trail on every push and PR and uploads the JSON verify report as the `trail-verify-report` artifact.

## Becoming a plugin (Wrapping the core: VS Code plugin and other UIs)

All business logic lives in `packages/core` (`@setuptrail/core`) as a pure library with **zero `vscode` imports**. It exposes `loadRunbook()`, `replay()` / `replayRepo()`, `fingerprint()`, `detectDrift()`, `verifyRepo()`, `scheduleEntry()`, `watchRepo()`, `renderReport()` and the `ReplayEmitter` event bus (`stepStart` / `stepOutput` / `stepResult`). Any UI is a thin subscriber:

- **packages/cli** — a thin commander wrapper over that API (`trail replay`, `trail verify`, `trail watch`, `trail import`).
- **packages/vscode** — the only package that imports `vscode`. It subscribes to the core events, renders a TreeView of steps with pass/fail/drift icons (`TrailTreeProvider`), registers `setuptrail.runStep`, `setuptrail.replayFromHere`, `setuptrail.refresh`, `setuptrail.checkDrift` and `setuptrail.classifyLastFailure`, and pipes step output into a VS Code Terminal. It activates on `workspaceContains:trail.yaml`.

```bash
npm run compile:vscode    # tsc -b packages/vscode → packages/vscode/dist/extension.js
npm run package:vscode    # esbuild bundles extension + core into one CommonJS file (vscode stays external)
```

`package:vscode` is the shipping path: esbuild inlines `@setuptrail/core` into a single file and leaves `vscode` external (the host provides it at runtime). `packages/vscode/test/bundle.test.ts` smoke-tests the bundle: it builds it, injects a stub `vscode` module the way the VS Code host does, calls `activate()` against a workspace folder containing a `trail.yaml`, and asserts the tree view, terminal and all five commands register.

To wrap the core in another UI — a JetBrains plugin, a web dashboard, a GitHub Action — depend on `@setuptrail/core`, call `loadRunbook()` + `replay()` with your own `ReplayEmitter` listeners, and render `renderReport()` output. No business logic needs to be duplicated.

## The runbook: trail.yaml

The runbook lives at the repo root as `trail.yaml`. It is an ordered list of steps; each step has commands, optional verification hooks, required binaries/ports, a timeout, tags, and optional input files for incremental caching:

```yaml
version: 1            # optional, defaults to 1
name: my-project      # optional
steps:                # ordered, at least one, unique ids (enforced by the loader)
  - id: install       # required; [a-zA-Z0-9][a-zA-Z0-9._-]*
    description: Install dependencies   # optional
    commands:         # required, non-empty shell command lines
      - npm ci
    verify:           # optional; step is green only if these exit 0
      - npm ls --depth=0
    requires:         # optional
      binaries: [node]
      ports: [3000]
    timeout: 300      # optional, seconds
    tags: [setup]     # optional
    inputs:           # optional; files whose content hashes feed the cache key
      - package.json
      - package-lock.json
```

SetupTrail is self-hosting: this repo's own `trail.yaml` (install → build → test → lint) is replayed end-to-end inside a clean clone by the e2e test suite.

Validate a runbook programmatically with `parseRunbook(data)` / `safeParseRunbook(data)`, or load one from disk with `loadRunbook(repoDir)` (throws `RunbookLoadError` with codes `NOT_FOUND`, `YAML_PARSE_ERROR`, `SCHEMA_ERROR`, `DUPLICATE_STEP_ID`).

## Recording a trail (capture mode)

Capture mode records every command you run while setting a repo up. The `trail-record` shell wrapper (built to `packages/cli/dist/trail-record`) runs your command transparently — its stdout/stderr and exit code pass through untouched — and appends one JSONL entry to `<repo>/.setuptrail/trail.jsonl` with the command, cwd, exit code, duration, timestamps, and the last N lines of each output stream.

```bash
npm run build   # produces packages/cli/dist/trail-record (executable)

# record commands while setting the repo up:
packages/cli/dist/trail-record --step install --tag setup -- npm ci
packages/cli/dist/trail-record --step build -- npm run build

# or point it at a repo without cd-ing:
SETUPTRAIL_REPO=/path/to/repo packages/cli/dist/trail-record -- npm ci
```

Options: `--repo <dir>` (default `$SETUPTRAIL_REPO` or cwd), `--step <id>`, `--tag <tag>` (repeatable), `--tail <n>` (output lines kept, default 50), `--max-chars <n>` (default 20000), `--quiet`. The wrapper always exits with the recorded command's own exit code.

Each JSONL line looks like:

```json
{"v":1,"startedAt":"...","finishedAt":"...","command":"npm ci","cwd":"/repo","exitCode":0,"durationMs":4210,"stdoutTail":"added 512 packages","stderrTail":"","failed":false,"stepId":"install","tags":["setup"]}
```

The core library exposes the same store for programmatic use:

```ts
import { appendTrailEntry, readTrailEntries, clearTrailLog } from '@setuptrail/core';

await appendTrailEntry({ repoDir: '/repo', entry }); // appends one line
const entries = await readTrailEntries('/repo');     // [] when no log yet
```

Malformed lines raise `TrailLogError` (`code: 'PARSE_ERROR'`) with the 1-based `lineNumber` so corruption is easy to locate.

## Importing a recorded trail (import / synthesize)

A recorded log is a flat stream; `trail import` (alias `trail synthesize`) turns it into an ordered, replayable `trail.yaml`:

```bash
trail import --repo /path/to/repo            # writes /path/to/repo/trail.yaml
trail import --stdout                        # print the YAML instead
trail import --out runbook.yaml --name "Recorded trail" --verify-all
```

The synthesis rules (implemented in `packages/core/src/synthesize.ts`):

- **Grouping** — entries with a recorded `--step` id join that step; untagged entries are grouped by the first word of their command (`git clone …` → step `git`). Step order follows first appearance in the log.
- **Dedupe** — repeated commands within a step are collapsed, keeping first-occurrence order; the CLI reports how many were dropped.
- **Verify inference** — a command that exited 0 becomes a `verify` hook when it looks like a check (`test`, `lint`, `build`, `check`, `verify`, `typecheck`, …) or when `--verify-all` is set; entries recorded with `phase: "verify"` always verify. Failed commands are skipped rather than replayed.
- **Round-trip** — the emitted YAML is validated against the runbook schema and re-parses through `parseRunbookText`.

The same API is available programmatically:

```ts
import { readTrailEntries, synthesizeRunbook, renderRunbookYaml } from '@setuptrail/core';

const entries = await readTrailEntries('/repo');
const { runbook, duplicatesDropped, skippedFailedEntries } = synthesizeRunbook(entries, { name: 'Recorded trail' });
const yaml = renderRunbookYaml(runbook); // valid trail.yaml text
```

## Replaying the runbook

The replay engine (`packages/core/src/replay.ts`) runs steps in order, fail-fast, with per-step timeouts. A step is only green if its own `verify` commands also exit 0 — no silently broken steps.

```ts
import { replay, replayRepo, ReplayEmitter } from '@setuptrail/core';

const result = await replayRepo({ repoDir: '/repo' });          // loads trail.yaml for you
// or with full control:
const runbook = await loadRunbook('/repo');
const emitter = new ReplayEmitter();
emitter.on('stepStart',  (p) => console.log(`▶ ${p.step.id}`));
emitter.on('stepOutput', (p) => process.stdout.write(p.chunk));
emitter.on('stepResult', (p) => console.log(`${p.stepId}: ${p.result.status}`));
const r = await replay({ repoDir: '/repo', runbook, emitter, cache: true });
```

Options on `replay()`:

| Option | Effect |
| --- | --- |
| `from: '<stepId>'` | start at this step (inclusive); earlier steps are filtered out |
| `only: ['setup']` | only run steps carrying at least one of these tags |
| `dryRun: true` | plan without executing: no processes, no trail entries |
| `cache: true` | skip steps whose command hash + input files are unchanged since they last passed |
| `force: true` | bypass the cache and re-run everything (passing steps refresh their records) |
| `record: false` | do not append executed commands to the trail log |
| `emitter` | `ReplayEmitter` receiving `stepStart` / `stepOutput` / `stepResult` events |

Skipped steps carry a `skipReason`: `'filtered'` (not selected), `'fail-fast'` (an earlier step failed), or `'cached'` (incremental cache hit). The cache lives in `.setuptrail/cache.json`; failed steps are never cached.

The CLI exposes the same surface:

```bash
node packages/cli/dist/index.js replay                 # full replay
node packages/cli/dist/index.js replay --from build    # start at the build step
node packages/cli/dist/index.js replay --only setup    # only steps tagged "setup"
node packages/cli/dist/index.js replay --dry-run       # print the plan, run nothing
node packages/cli/dist/index.js replay --cache         # skip unchanged steps
node packages/cli/dist/index.js replay --cache --force # re-run everything
```

## Scheduling verification

`trail verify` runs one verification pass: it replays the runbook, diffs a fresh environment fingerprint against the recorded baseline (`.setuptrail/env.baseline.json`), and renders the report. Exit code is 0 only when every step passed *and* no drift was found — so it works as a pre-push hook or CI gate.

```bash
node packages/cli/dist/index.js verify            # human markdown report
node packages/cli/dist/index.js verify --json     # machine-readable JSON report
node packages/cli/dist/index.js verify --repo /path/to/repo
```

To re-verify on a schedule, emit a scheduling artifact:

```bash
# cron: prints a crontab line, e.g.
#   0 9 * * * cd /repo && trail verify --json >> /repo/.setuptrail/verify.log 2>&1
node packages/cli/dist/index.js verify --schedule cron
# install it with `crontab -e`

# launchd: prints a StartInterval plist (every 24h)
node packages/cli/dist/index.js verify --schedule launchd
# save as ~/Library/LaunchAgents/com.setuptrail.verify.plist and `launchctl load` it
```

For interactive use, `trail watch` re-runs verification whenever a lockfile or config file changes (`trail.yaml`, `package-lock.json`, `.nvmrc`, `.env`, …) — a polling watcher, no daemon:

```bash
node packages/cli/dist/index.js watch --repo /path/to/repo --poll 1000
```

Programmatic equivalents: `verifyRepo({ repoDir, runbook })` returns `{ ok, result, drift, rendered }`, `scheduleEntry({ scheduler, trailPath, repoDir })` returns the cron/launchd text, and `watchRepo({ repoDir, runbook, pollMs })` returns a handle whose emitter fires `change` and `verify` events (`handle.stop()` to end it).

## Reading the drift report

Drift detection (`packages/core/src/drift.ts`) diffs the *current* environment fingerprint against the *recorded baseline* and names the exact step id plus the changed field. The fingerprint (`fingerprint()` → `.setuptrail/env.json`) records node/package-manager versions, lockfile name + sha256, git SHA + dirty flag, OS/arch, required binaries with versions, and listening TCP ports; `recordBaseline()` copies it to `.setuptrail/env.baseline.json`.

```ts
import { fingerprint, recordBaseline, readBaseline, detectDrift } from '@setuptrail/core';

await fingerprint({ repoDir: '/repo', binaries: ['node', 'git'] }); // snapshot env.json
await recordBaseline('/repo');                                      // freeze as baseline

const baseline = await readBaseline('/repo');
const current = await fingerprint({ repoDir: '/repo' });
const report = detectDrift({ runbook, baseline, current });
// report.drifted: boolean
// report.findings: [{ stepId: 'install', change: { kind: 'lockfile', field: 'lockfile.sha256', ... } }]
```

Each finding maps a fingerprint field to the runbook steps it affects:

- `node.version` / `packageManager.*` → every step requiring that binary (or all steps when none declares it)
- `lockfile.*` → every step whose commands touch the lockfile (`npm/pnpm/yarn install`, …)
- `binaries[i]` → every step whose `requires.binaries` lists it
- `listeningPorts` → every step whose `requires.ports` includes the port that appeared or disappeared
- `git.*` / `os.*` → repo-wide changes attributed to every step

The rendered report (`renderReport({ result, runbook, drift })`) gives you both formats from one call: a markdown report (verdict banner, failing step with command / exit code / log tail / fix hint, per-step table, drift section) and a stable, versioned JSON shape (`v: 1`) for CI gates. `trail verify` prints markdown by default and JSON with `--json`.

## Failure classification and fix hints

When a step fails, the classifier (`packages/core/src/classify.ts`) inspects the recorded output and attaches a fix hint:

| Kind | Typical trigger | Hint |
| --- | --- | --- |
| `port-in-use` | `EADDRINUSE` in stderr | free the port / change it |
| `missing-binary` | `ENOENT ... command not found` | install the binary |
| `version-mismatch` | required version not satisfied | pin with nvm/volta |
| `lockfile-change` | lockfile drifted from expectations | re-run install step |
| `network-offline` | offline / DNS failures | check connectivity or use a mirror |
| `timeout` | step timeout killed the process | raise `timeout` or split the step |
| `unknown` | nothing matched | raw error summary |

Use `classifyStepResult(result)`, `classifyReplayResult(result)`, or `classifyTrailEntry(entry)` to get a `ClassifiedFailure` with `kind` and `hint` (summary + suggested commands). The VS Code command `setuptrail.classifyLastFailure` surfaces the same hint for the most recent failed step.

## The core API

`@setuptrail/core` is the single source of business logic: a pure library with zero `vscode` imports, so any UI (CLI, VS Code, web dashboard, GitHub Action) is a thin subscriber. Everything below is exported from the package root (`import { … } from '@setuptrail/core'`).

### Runbook schema and loading

| Export | Purpose |
| --- | --- |
| `RunbookSchema`, `StepSchema`, `RequiresSchema` | zod schemas for `trail.yaml` (steps, commands, verify, requires, timeout, tags, inputs) |
| `parseRunbook(data)` / `safeParseRunbook(data)` | validate an already-parsed object; throws / returns a `SafeParseResult` |
| `parseRunbookText(text)` | parse YAML text and validate it in one call |
| `resolveRunbookPath(repoDir)` | the absolute path `loadRunbook` would read |
| `loadRunbook(repoDir)` / `safeLoadRunbook(repoDir)` | resolve `trail.yaml` under a repo dir and return the ordered `Runbook`; throws `RunbookLoadError` with codes `NOT_FOUND`, `YAML_PARSE_ERROR`, `SCHEMA_ERROR`, `DUPLICATE_STEP_ID` |
| `RUNBOOK_FILENAME` | the `'trail.yaml'` constant |

Types: `Runbook`, `Step`, `Requires`.

### Capture store (JSONL trail log)

| Export | Purpose |
| --- | --- |
| `appendTrailEntry({ repoDir, entry })` | append one JSONL line to `.setuptrail/trail.jsonl` |
| `readTrailEntries(repoDir)` | read the log back (`[]` when absent); malformed lines raise `TrailLogError` with a 1-based `lineNumber` |
| `clearTrailLog(repoDir)` | delete the log |
| `trailLogPath(repoDir)`, `TRAIL_DIR`, `TRAIL_LOG_FILENAME` | path helpers and constants |
| `tailOutput(text, lines, maxChars)` | the tail-truncation helper the `trail-record` wrapper uses |
| `DEFAULT_TAIL_LINES`, `DEFAULT_MAX_TAIL_CHARS` | the wrapper's default tail limits |

Types: `TrailEntry`, `AppendTrailEntryOptions`.

### Fingerprint, baseline and drift

| Export | Purpose |
| --- | --- |
| `fingerprint({ repoDir, binaries })` | snapshot node/pm versions, lockfile hash, git SHA, OS/arch, binary versions, listening ports to `.setuptrail/env.json` |
| `writeFingerprint` / `readFingerprint` | read/write the snapshot |
| `envPath(repoDir)`, `ENV_FILENAME`, `LOCKFILE_CANDIDATES` | path helper and constants |
| `recordBaseline(repoDir)` | copy the snapshot to `.setuptrail/env.baseline.json` |
| `readBaseline(repoDir)` | read the baseline (null when none recorded) |
| `baselinePath(repoDir)`, `BASELINE_FILENAME` | baseline path helper and constant |
| `detectDrift({ runbook, baseline, current })` | diff fingerprints and map each change to the affected step ids |
| `diffFingerprints(baseline, current)` / `affectedStepIds(...)` | the raw diff and step mapping underneath `detectDrift` |
| `detectPackageManager`, `detectLockfile`, `detectGit`, `probeBinaries`, `scanListeningPorts` | the host probes; `defaultHostAdapter` is the real one, and `HostAdapter` lets tests stub the host |
| `parseProcNetTcp`, `parseLsofListen`, `parseNetstatListen` | the port-scanning parsers behind `scanListeningPorts` |
| `FingerprintError`, `DriftError` | typed errors raised by the fingerprinter and drift module |

Types: `EnvironmentFingerprint`, `FingerprintOptions`, `HostAdapter`, `BinaryStatus`, `ListeningPort`, `DriftKind`, `DriftChange`, `DriftFinding`, `DriftReport`, `DetectDriftOptions`.

### Replay engine

| Export | Purpose |
| --- | --- |
| `replay({ repoDir, runbook, … })` | run steps in order, fail-fast, per-step timeouts, verify hooks; options `from`, `only`, `dryRun`, `cache`, `force`, `record`, `emitter`, `env`, `shell` |
| `replayRepo({ repoDir, … })` | load `trail.yaml` for you, then `replay()` |
| `ReplayEmitter` | event bus: `stepStart`, `stepOutput`, `stepResult` |
| `selectStepIds(runbook, options)` | the `--from` / `--only` filtering logic |
| `ReplayError` | typed error raised by the replay engine |

Types: `CommandResult`, `CommandPhase`, `StepResult`, `ReplayResult`, `ReplayOptions`, `StepStatus`, `SkipReason`, `StepStartEvent`, `StepOutputEvent`, `StepResultEvent`.

### Incremental cache

`cachePath`, `readCache`, `writeCache`, `clearCache`, `computeStepKey`, `checkCache`, `recordCacheHit`, `invalidateCacheStep`, `expandGlob` — the `.setuptrail/cache.json` store keyed on command hash + input-file hashes; `CACHE_FILENAME` and `CACHE_VERSION` are the path and format-version constants. Types: `CacheEntry`, `CacheFile`, `CacheDecision`, `StepKeyOptions`.

### Classification, reports, scheduling

| Export | Purpose |
| --- | --- |
| `classifyFailure`, `classifyCommandResult`, `classifyStepResult`, `classifyReplayResult`, `classifyTrailEntry` | attach a `ClassifiedFailure` (`kind` + `hint`) to recorded output |
| `extractPort`, `extractMissingBinary`, `extractRequiredVersion`, `extractHost` | the output-scraping helpers the classifier is built from |
| `portInUseHint`, `missingBinaryHint`, `versionMismatchHint`, `lockfileChangeHint`, `networkOfflineHint`, `timeoutHint` | the individual fix-hint builders |
| `buildReport` / `renderMarkdown` / `renderJson` / `renderReport` | the dual-format report renderer (`renderReport` returns both) |
| `formatDuration(ms)` | the human duration formatter used in reports |
| `verifyRepo({ repoDir, runbook })` | one verification pass: replay + drift diff + report; `ok` gates CI |
| `scheduleEntry({ scheduler, trailPath, repoDir })` | emit a cron line or launchd plist |
| `watchRepo({ repoDir, runbook, pollMs })` | polling watcher handle (`emitter` fires `change` / `verify`; `stop()` ends it) |
| `requiredBinaries(runbook)` | deduplicated binaries the runbook needs |
| `DEFAULT_WATCH_FILES` | the lockfile/config paths `watchRepo` polls by default |
| `CORE_VERSION`, `coreBanner()` | package version and the smoke-check banner string |

Types: `FailureKind`, `FixHint`, `ClassifyInput`, `ClassifiedFailure`, `TrailReport`, `ReportStepSummary`, `ReportFailure`, `ReportDrift`, `BuildReportOptions`, `RenderedReport`, `VerifyOptions`, `VerifyOutcome`, `Scheduler`, `ScheduleOptions`, `ScheduleEntry`, `WatchOptions`, `WatchHandle`.

### Synthesis (import)

`synthesizeRunbook(entries, options)`, `synthesizeTrailYaml(entries, options)`, `renderRunbookYaml(runbook)`, `inferVerifyCommand`, `stepIdFromCommand` — turn a recorded JSONL log into an ordered, schema-valid `trail.yaml`. Types: `SynthesizeOptions`, `SynthesizeResult`.

## Project layout

npm workspaces on Node 20+, TypeScript, vitest, eslint:

- `packages/core` — pure library (`@setuptrail/core`): runbook schema (zod), loader, replay engine, capture store, fingerprinter, drift detection, failure classifier, report renderer, cache, scheduling. Zero `vscode` imports.
- `packages/cli` — thin commander wrapper (`trail`) over the core API, plus the `trail-record` capture wrapper.
- `packages/vscode` — the VS Code extension shell (TreeView, commands, terminal piping).
- `scripts/docs-check.mjs` — the `docs:check` script that validates this README.
- `.github/workflows/trail.yml` — GitHub Actions workflow that replays this repo's self-hosted `trail.yaml` (install → build → test → lint) on every push and PR and uploads the JSON verify report.

## Development

```bash
npm install          # install all workspaces
npm test             # run the vitest suite across all packages (incl. e2e self-hosted replay)
npm run build        # tsc -b across all packages
npm run lint         # eslint (flat config)
npm run typecheck    # tsc -b without emit
npm run compile:vscode  # compile the VS Code extension shell (tsc)
npm run package:vscode  # esbuild-bundle the extension (core inlined, vscode external)
npm run docs:check   # validate this README (sections, commands, no truncation)
```

## CI: replaying the trail with GitHub Actions

`.github/workflows/trail.yml` runs the self-hosted runbook on every push to `main` and on every pull request: it checks out the repo, sets up Node 20 with the npm cache, then executes the same four steps `trail.yaml` declares — `npm ci`, `npm run build`, `npm test`, `npm run lint` — and finally runs `node packages/cli/dist/index.js verify --json`, uploading the machine-readable report as the `trail-verify-report` artifact.

Drift checking is intentionally off in CI: the recorded baseline (`.setuptrail/env.baseline.json`) captures a developer machine's node version, lockfile hash and git SHA, which never matches a fresh runner — the replay itself is the meaningful CI gate. Locally, `trail verify` still diffs against the baseline and reports drift.

See `SENTRY-PLAN.md` for the full build plan and `SENTRY-LOG.md` for the build log.